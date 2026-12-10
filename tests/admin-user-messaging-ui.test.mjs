import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

const backend = await readFile(resolve("admin.js"), "utf8");
let frontend;
for (const candidate of ["../frontend/user-ui3.js", "frontend/user-ui3.js", "../disfilm.github.io-main/user-ui3.js", "disfilm.github.io-main/user-ui3.js"]) {
  try { frontend = await readFile(resolve(candidate), "utf8"); break; } catch {}
}
if (!frontend) throw new Error("frontend/user-ui3.js test kaynağı bulunamadı");

test("admin user list exposes account details including registered email", () => {
  assert.match(backend, /SELECT id, register_number, username, email, is_email_verified, is_admin/);
  assert.match(frontend, /Hesap Detayları/);
  assert.match(frontend, /E-posta doğrulaması/);
  assert.match(frontend, /Kayıt tarihi/);
});

test("admin can send in-app messages through the existing messages table", () => {
  assert.ok(backend.includes("const userMessageMatch = path.match"));
  assert.ok(backend.includes("/message$/"));
  assert.ok(backend.includes("INSERT INTO messages (from_user_id, to_user_id, content, created_at)"));
  assert.match(frontend, /Mesaj Gönder/);
  assert.match(frontend, /\/admin\/users\/\$\{id\}\/message/);
});

test("admin user contact UI does not add email sending", () => {
  assert.doesNotMatch(backend, /RESEND_API_KEY|api\.resend\.com|users\/\(\d\+\)\/email/);
  assert.doesNotMatch(frontend, /E-posta Gönder|\/admin\/users\/\$\{id\}\/email/);
});
