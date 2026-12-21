import { test } from "node:test";
import assert from "node:assert/strict";
import nodemailer, { type SendMailOptions } from "nodemailer";
import { hostingerMailer } from "../src/alerts.ts";

// Exercise the real installed Nodemailer composer while keeping all email on this machine.
test("Hostinger alert adapter retains TLS settings and composes recipients, subject and text", async (t) => {
  const transport = nodemailer.createTransport({ streamTransport: true, buffer: true, newline: "unix" });
  const send = transport.sendMail.bind(transport);
  const messages: string[] = [];
  t.mock.method(transport, "sendMail", async (message: SendMailOptions) => {
    const result = await send(message);
    assert.deepEqual(result.envelope.to, ["office@example.test", "owner@example.test"]);
    assert.equal(result.envelope.from, "alerts@example.test");
    messages.push(result.message.toString());
    return result;
  });
  t.mock.method(nodemailer, "createTransport", (options: unknown) => {
    assert.deepEqual(options, {
      host: "smtp.hostinger.com", port: 465, secure: true,
      auth: { user: "alerts@example.test", pass: "test-only-password" }, connectionTimeout: 20_000,
    });
    return transport;
  });
  await hostingerMailer({
    via: "hostinger", from: "alerts@example.test", password: "test-only-password",
    tenantId: "", clientId: "", to: ["office@example.test", "owner@example.test"],
    subject: "Studio security compatibility", text: "Test only: no email leaves this machine.",
  });
  assert.equal(messages.length, 1);
  assert.match(messages[0]!, /Subject: Studio security compatibility/);
  assert.match(messages[0]!, /Test only: no email leaves this machine\./);
  assert.match(messages[0]!, /From: Marva Social Studio <alerts@example\.test>/);
});
