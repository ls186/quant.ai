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
		await import("./helpers/verifiedBinance");
		const policyUrl = "/api/market-discovery/policy";
		const headers = { Authorization: "Bearer " + token, "Content-Type":"application/json" };
		for(const op of ["candidates","explain?instrumentId=BTC"]){
            const url="/api/market-discovery/"+op;
            assert.equal((await app.request(url)).status,403);
            const response=await app.request(url,{headers});
            assert.equal(response.status,200);
            assert.equal(response.headers.get("cache-control"),"no-store");
        }
        assert.equal((await app.request("/api/market-discovery/explain",{headers})).status,400);
        assert.equal((await app.request("/api/market-discovery/candidates?batchId=expired",{headers})).status,409);
        const observationUrl="/api/market-discovery/equity";
		assert.equal((await app.request(observationUrl)).status,403);
		assert.equal((await app.request(observationUrl,{headers})).status,200);
		const probeUrl="/api/tokenized-stock-contracts/watchlist/recommend";
		assert.equal((await app.request(probeUrl,{method:"POST",body:"{}"})).status,403);
		assert.equal((await app.request(probeUrl,{method:"POST",headers,body:'{"client":{}}'})).status,400);
		const assetUrl = policyUrl + "?assetClass=crypto_perp";
		assert.equal((await app.request(assetUrl)).status,403);
		const first = await app.request(assetUrl,{headers});
		assert.equal(first.status,200);
		const {policy} = await first.json() as any;
		assert.equal(policy.revision,0);
		const post = (suffix:string,body:object)=>app.request(policyUrl+suffix,{headers,method:"POST",body:JSON.stringify(body)});
		const preview = await post("/preview",{...policy,deniedSymbols:["BTC"]});
		assert.equal(preview.status,200);
		const {previewId,removed} = await preview.json() as any;
		assert.ok(removed.includes("BTC"));
		const request = {previewId,expectedRevision:0};
		assert.equal((await post("/apply",request)).status,200);
		assert.equal((await post("/apply",request)).status,409);
		const after = await (await app.request(assetUrl,{headers})).json() as any;
		assert.equal(after.policy.revision,1);
        const explanation=await (await app.request("/api/market-discovery/explain?instrumentId=BTC",{headers})).json() as any;
        assert.equal(explanation.revision,1);
        assert.equal(explanation.rows[0].access,"explicit_deny");
		assert.ok(!after.effective.includes("BTC"));
		assert.equal((await app.request("/api/scanner/symbol-filter",{headers,method:"PATCH",body:JSON.stringify({blacklist:[]})})).status,409);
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
