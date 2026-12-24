// The page a sign-in opens: its code to approve, then the way back to Claude.
import { randomBytes } from "node:crypto";
import type { ServerResponse } from "node:http";

const escapeHtml = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ]!,
  );

const page = (
  response: ServerResponse,
  status: number,
  title: string,
  body: string,
  script = "",
) => {
  const nonce = randomBytes(16).toString("base64");
  response.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "x-frame-options": "DENY",
    "referrer-policy": "no-referrer",
    "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; connect-src 'self'; script-src 'nonce-${nonce}'; frame-ancestors 'none'`,
  });
  response.end(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:34rem;margin:3rem auto;padding:0 1rem;color:#222}
.code{font:700 2.4rem/1.2 ui-monospace,monospace;letter-spacing:.12em;margin:1rem 0}
pre{background:#f3f3f3;padding:.75rem;border-radius:6px;white-space:pre-wrap}</style></head>
<body>${body}${script ? `<script nonce="${nonce}">${script}</script>` : ""}</body></html>`);
};

export const refusalPage = (response: ServerResponse, reason: string) =>
  page(
    response,
    400,
    "ADM connector refused",
    `<h1>This connection request was refused</h1><p>${escapeHtml(reason)}</p>`,
  );

export type PendingApproval = {
  approvalId: string;
  userCode: string;
  clientName: string;
  redirectHost: string;
};

export const approvalPage = (
  response: ServerResponse,
  approval: PendingApproval,
) =>
  page(
    response,
    200,
    "Approve ADM connector",
    `<main data-approval="${escapeHtml(approval.approvalId)}" data-user-code="${escapeHtml(approval.userCode)}">
<h1>Connect ${escapeHtml(approval.clientName)} to ADM</h1>
<p>On a machine where you run <code>adm</code>, approve this connector:</p>
<p class="code">${escapeHtml(approval.userCode)}</p>
<pre>adm external-mcp approve ${escapeHtml(approval.userCode)}</pre>
<p>After approval this page returns to <b>${escapeHtml(approval.redirectHost)}</b>. The code expires in 10 minutes. If you did not start this connection, do not approve it.</p>
<p id="status">Waiting for approval…</p></main>`,
    `const main=document.querySelector("main"),status=document.getElementById("status");
(async()=>{for(;;){let body;try{const r=await fetch("/authorize/wait?approval="+encodeURIComponent(main.dataset.approval));body=await r.json();}catch{await new Promise(r=>setTimeout(r,2000));continue;}
if(body.status==="pending")continue;if(body.redirect){status.textContent="Approved. Returning to Claude…";location.replace(body.redirect);return;}
status.textContent=body.message||(body.error==="unavailable"&&"ADM is unavailable right now. Connect again from Claude.")||"This sign-in can no longer be approved. Connect again from Claude.";return;}})();`,
  );
