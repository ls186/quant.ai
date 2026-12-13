import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";

async function main() {
	const temporary = await mkdtemp(join(tmpdir(), "quant-dashboard-security-"));
	const url = `file:${join(temporary, "test.db").replaceAll("\\", "/")}`;
	const password = "test-dashboard-security-password";
	Object.assign(process.env, { DATABASE_URL: url, CLOSE_POSITION_PASSWORD: password, NODE_ENV: "production" });
	const db = createClient({ url });
	try {
		await db.execute("CREATE TABLE system_config (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT)");
		const { createApiRoutes } = await import("../../src/api/routes");
		const app = createApiRoutes();

		const health = await app.request("/api/healthz");
		assert.equal(health.status, 200);
		assert.deepEqual(await health.json(), { ok: true });
		assert.equal((await app.request("/api/features")).status, 200);
		for (const path of ["/api/account", "/api/positions", "/api/runtime-config", "/api/healthz/details", "/api/history", "/api/trades", "/api/scanner/signals/stream"]) {
			assert.equal((await app.request(path)).status, 403, path);
			assert.equal((await app.request(path, { method: "HEAD" })).status, 403, `HEAD ${path}`);
		}

		const login = await app.request("/api/login", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ password }),
		});
		assert.equal(login.status, 200);
		const setCookie = login.headers.get("Set-Cookie") ?? "";
		for (const attribute of ["HttpOnly", "Secure", "SameSite=Strict"]) assert.ok(setCookie.includes(attribute), attribute);
		const cookie = setCookie.split(";")[0];
		const { token } = await login.json() as { token: string };
		const resume = await app.request("/api/session", { method: "POST", headers: { Authorization: `Bearer ${token}` } });
		assert.equal(resume.status, 204);
		assert.equal(resume.headers.get("Set-Cookie")?.split(";")[0], cookie);
		assert.equal((await app.request("/api/session", { method: "POST", headers: { Cookie: cookie } })).status, 403);
		assert.equal((await app.request("/api/runtime-config", { headers: { Cookie: cookie } })).status, 200);
		assert.equal((await app.request("/api/runtime-config", { headers: { Authorization: `Bearer ${token}` } })).status, 200);
		const details = await app.request("/api/healthz/details", { headers: { Cookie: cookie } });
		assert.equal(details.status, 200);
		assert.equal(details.headers.get("Cache-Control"), "no-store");
		assert.ok("build" in await details.json() as object);
		assert.equal((await app.request("/api/runtime-config", { method: "PATCH", headers: { Cookie: cookie } })).status, 403);
		assert.equal((await app.request("/api/agent/v1/admin/tokens", { headers: { Cookie: cookie } })).status, 403);
		const logout = await app.request("/api/logout", { method: "POST", headers: { Cookie: cookie } });
		assert.equal(logout.status, 204);
		assert.match(logout.headers.get("Set-Cookie") ?? "", /Max-Age=0/);
		process.env.CLOSE_POSITION_PASSWORD = "rotated-dashboard-password";
		assert.equal((await app.request("/api/runtime-config", { headers: { Cookie: cookie } })).status, 403);
	} finally {
		db.close();
		await rm(temporary, { recursive: true, force: true }).catch(() => {});
	}
}

main().then(() => process.exit(0), (error) => {
	console.error(error);
	process.exit(1);
});
