// ADM-205 spike, not for merging. The runner's lease, fence and after-lease
// boot (packages/runner/src/main.ts and lifecycle-availability.ts at a56ed72)
// against a lifecycle that comes and goes. run.sh sets the constants below.
//
// One tick is about 100 s: the 300 s lease is 3 ticks, and the runner finishes
// at least one renewal in every tick.

type Fault = "none" | "400-fences" | "boot-once" | "no-expiry" | "stale-timer";
const FAULT: Fault = "none";
/** The lifecycle may die after the status line, before the whole body. */
const CUT_REPLIES: boolean = false;
/** An outage may also end before any renewal has noticed it. */
const SHORT_OUTAGES: boolean = false;
/** The old Pod may be deleted, which revokes its lease (TASK-91). */
const MOVES: boolean = false;
const OUTAGES: number = 2;
/** How far the runner's clock is behind the lifecycle's, in ticks. */
const SKEW: number = 0;
const LEASE = 3;

type Lifecycle = "up" | "down" | "ownerless";
type Reply = "none" | "sent" | "granted" | "unavailable" | "rejected" | "cut";

// The lifecycle
let lifecycle: Lifecycle = "up";
let outagesLeft = OUTAGES;
let serverLeft = LEASE;
let revoked = false;
let other = false;

// The runner
let fenced = false;
let left = LEASE + SKEW;
let timer = LEASE + SKEW;
let reply: Reply = "none";
let replyLeft = 0;
let replyFresh = false;
let due = false;
let check: "none" | "ok" | "unavailable" = "none";
let suspended = false;

// The after-lease command and Claude
let boot: "running" | "succeeding" | "failing" | "ended" = "running";
let reconnectedDuringBoot = false;
let rerunOnReconnect = false;
let claude = false;

// Only for the properties. outageAge: ticks without a lifecycle since the last
// renewal it granted.
let outageAge = 0;
let early = false;
let overdue = false;

const startBoot = () => {
  boot = "running";
  reconnectedDuringBoot = false;
};
const suspend = () => {
  if (!fenced) suspended = true;
};
const restore = () => {
  if (fenced || !suspended) return;
  suspended = false;
  if (boot !== "ended") reconnectedDuringBoot = true;
  if (rerunOnReconnect) {
    rerunOnReconnect = false;
    startBoot();
  }
};
const fence = () => {
  fenced = true;
  // An outage of 2 ticks can use up a lease that was already 1 tick old.
  if (!revoked && outageAge < LEASE - 1) early = true;
};

// ---- time

/** @fair */
export const tick = () => {
  // A renewal ends within its tick, and an armed timer fires on time.
  if (!fenced && (due || timer === 0)) return;
  if (fenced && serverLeft === 0) return;
  if (!fenced && left === 0) overdue = true;
  if (serverLeft > 0) serverLeft -= 1;
  if (lifecycle !== "up" && outageAge < LEASE) outageAge += 1;
  if (fenced) return;
  if (left > 0) left -= 1;
  if (timer > 0) timer -= 1;
  if (replyLeft > 0) replyLeft -= 1;
  replyFresh = false;
  due = true;
};

// ---- the lifecycle

export const outage = (kind: "down" | "ownerless") => {
  if (lifecycle !== "up" || outagesLeft === 0) return;
  // Two outages with no renewal between them count as one: not modelled.
  if (due || suspended) return;
  lifecycle = kind;
  outagesLeft -= 1;
};
/** @fair */
export const lifecycleReturns = () => {
  if (lifecycle === "up") return;
  if (!SHORT_OUTAGES && !fenced && !suspended) return;
  lifecycle = "up";
  // The runner renews every 10 s, so it asks again well within this tick.
  if (!fenced) due = true;
  replyFresh = false;
};
/** @fair */
export const answerRenewal = () => {
  if (reply !== "sent") return;
  if (lifecycle === "down") reply = "unavailable";
  else if (lifecycle === "ownerless")
    reply = FAULT === "400-fences" ? "rejected" : "unavailable";
  else if (revoked || other || serverLeft === 0) reply = "rejected";
  else {
    serverLeft = LEASE;
    replyLeft = LEASE;
    reply = "granted";
  }
};
export const dieWhileAnswering = () => {
  if (!CUT_REPLIES || reply !== "sent" || lifecycle !== "up") return;
  if (outagesLeft === 0 || revoked || other || serverLeft === 0) return;
  outagesLeft -= 1;
  lifecycle = "down";
  serverLeft = LEASE;
  reply = "cut";
};
export const oldPodDeleted = () => {
  if (!MOVES || revoked || other) return;
  revoked = true;
};
export const otherPodClaims = () => {
  if (other || lifecycle !== "up") return;
  if (!revoked && serverLeft > 0) return;
  // The runner's timer fires at the same second that the lease becomes free.
  if (!revoked && !fenced && timer === 0) return;
  other = true;
};

// ---- the runner

/** @fair */
export const sendRenewal = () => {
  if (fenced || reply !== "none") return;
  reply = "sent";
  replyFresh = true;
};
/** @fair */
export const readRenewal = () => {
  if (reply === "none" || reply === "sent") return;
  const result = reply;
  reply = "none";
  if (fenced) return;
  if (replyFresh) due = false;
  if (result === "unavailable") suspend();
  else if (result === "granted" && replyLeft > 0) {
    left = replyLeft + SKEW;
    if (FAULT !== "stale-timer") timer = replyLeft + SKEW;
    outageAge = 0;
    restore();
  } else fence();
  replyLeft = 0;
};
/** assertActive: asks before new work, waits while suspended. */
export const sendCheck = () => {
  if (fenced || suspended || check !== "none" || revoked || other) return;
  check = lifecycle === "up" ? "ok" : "unavailable";
};
/** @fair */
export const readCheck = () => {
  if (check === "none") return;
  const result = check;
  check = "none";
  if (result === "ok") restore();
  else suspend();
};
/** @fair */
export const deadline = () => {
  if (fenced || timer > 0) return;
  if (FAULT === "no-expiry") {
    timer = LEASE;
    return;
  }
  fence();
};

// ---- the after-lease command: adm-claude boot asks the lifecycle for a login

/** @fair */
export const bootAsksForLogin = () => {
  if (boot !== "running") return;
  boot = lifecycle === "up" ? "succeeding" : "failing";
};
/** @fair */
export const bootEnds = () => {
  if (boot !== "succeeding" && boot !== "failing") return;
  const failed = boot === "failing";
  boot = "ended";
  if (!failed) {
    claude = true;
    return;
  }
  if (fenced || FAULT === "boot-once") return;
  if (reconnectedDuringBoot) startBoot();
  else rerunOnReconnect = true;
};

// ---- kubelet: /health fails once fenced, so the container restarts

/** @fair */
export const containerRestarts = () => {
  if (!fenced || lifecycle !== "up" || revoked || other) return;
  fenced = false;
  serverLeft = LEASE;
  left = LEASE + SKEW;
  timer = LEASE + SKEW;
  reply = "none";
  replyLeft = 0;
  replyFresh = false;
  due = false;
  check = "none";
  suspended = false;
  claude = false;
  outageAge = 0;
  rerunOnReconnect = false;
  startBoot();
};

// ---- properties

/** A runtime never works past its own lease deadline. */
export const neverPastDeadline = () => !overdue;
/** An outage shorter than the lease never fences the runtime. */
export const shortOutageNeverFences = () => !early;
/** Never two Pods whose runners both take work. */
export const oneRunner = () => !(other && !fenced);
/** A fenced runtime has stopped its Claude too. */
export const fencedClaudeStopped = () => !(fenced && claude);
/** Once the lifecycle is back for good, Claude is too. @eventuallyAlways */
export const claudeComesBack = () => claude || revoked || other;
