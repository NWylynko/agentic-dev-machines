import assert from "node:assert/strict";

/** Follows a runner's /drain as the lifecycle does (src/workspace_power.rs). */
export function followDrain(t, workspaceUrl, force = false, headers = {}) {
  const controller = new AbortController();
  t.after(() => controller.abort());
  const lines = (async function* () {
    const response = await fetch(`${workspaceUrl}/drain`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ force }),
      signal: controller.signal,
    });
    assert.equal(response.status, 200, response.statusText);
    let text = "";
    for await (const chunk of response.body.pipeThrough(
      new TextDecoderStream(),
    )) {
      text += chunk;
      const complete = text.split("\n");
      text = complete.pop();
      for (const line of complete) if (line) yield JSON.parse(line);
    }
  })();
  const seen = [];
  const until = async (wanted) => {
    for (;;) {
      const { value, done } = await lines.next();
      assert.ok(!done, `the drain ended after ${JSON.stringify(seen)}`);
      seen.push(value);
      assert.equal(value.error, undefined);
      if (JSON.stringify(value) === JSON.stringify(wanted)) return;
      assert.ok(!value.drained, `drained early: ${JSON.stringify(seen)}`);
    }
  };
  return {
    seen,
    waitsFor: (waitingFor) => until({ waitingFor }),
    drained: () => until({ drained: true }),
    cancel: () => controller.abort(),
  };
}

/** The lifecycle's last question before it stops an idle agent (ADM-198). */
export async function askIdle(workspaceUrl, idleSeconds, headers = {}) {
  const controller = new AbortController();
  const response = await fetch(`${workspaceUrl}/drain`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ force: false, idleSeconds }),
    signal: controller.signal,
  });
  assert.equal(response.status, 200, response.statusText);
  let text = "";
  for await (const chunk of response.body.pipeThrough(
    new TextDecoderStream(),
  )) {
    text += chunk;
    const line = text.split("\n").find(Boolean);
    if (line && text.includes("\n")) {
      controller.abort();
      return JSON.parse(line);
    }
  }
  assert.fail(`the drain ended with ${JSON.stringify(text)}`);
}
