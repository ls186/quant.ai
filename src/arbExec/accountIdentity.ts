/**
 * Graded Account Identity Isolation Proof & Admission Guard (Review Refinement #2 + v2 Section 8.2).
 *
 * Identity key: `venue:network:tradingUid:marginDomain`.
 * Graded verification:
 * - `off`: Always refuses order execution.
 * - `paper`: Virtual only; no signing channel.
 * - `testnet`: Enforces official simulated endpoints (Binance `demo-fapi.binance.com`, OKX simulated header,
 *   Gate `fx-api-testnet.gateio.ws`), distinct key fingerprint from main system, hedge + cross mode, and non-withdrawal perms.
 * - `live`: Enforces read-only UID/permission proof (`enableWithdrawals=false`, `enableInternalTransfer=false`,
 *   non-overlapping UID & marginDomain against main account registry, zero shared collateral, plus optional
 *   HMAC-signed offline `mainUid` manifest for Binance futures identity mapping).
 *
 * Never relies on key-fingerprint difference alone to admit live accounts; never infers UID from balances.
 */

import { createHmac, randomUUID } from "node:crypto";
import type { Client } from "@libsql/client";
import { constantTimeEqualText } from "./stepUpAuth";
import type {
	AccountIdentityKey,
	ArbAccountAdmissionStatus,
	ArbAccountBindingRecord,
	ArbAccountProofInput,
	ArbExecMode,
	MainAccountIdentityDescriptor,
} from "./types";
import type { ArbVenue } from "../services/arbPaper/sizingAligner";

const DEFAULT_PROOF_TTL_MS = 5 * 60_000;

export function buildAccountIdentityKey(
	exchange: ArbVenue,
	network: "testnet" | "mainnet",
	tradingUid: string,
	marginDomain: string,
): AccountIdentityKey {
	return `${exchange}:${network}:${String(tradingUid).trim()}:${String(marginDomain).trim()}`;
}

export function signOfflineMainUidManifest(
	signingKey: string,
	payload: {
		mainUid: string;
		subUid: string;
		keyFingerprint: string;
		issuedAt: number;
		expiresAt: number;
	},
): string {
	const canonical = `${payload.mainUid}|${payload.subUid}|${payload.keyFingerprint}|${payload.issuedAt}|${payload.expiresAt}`;
	return createHmac("sha256", signingKey).update(canonical, "utf8").digest("hex");
}

const OFFICIAL_TESTNET_HOSTS: Record<ArbVenue, ReadonlySet<string>> = {
	binance: new Set(["demo-fapi.binance.com", "testnet.binancefuture.com"]),
	okx: new Set(["www.okx.com", "aws.okx.com"]),
	gate: new Set(["fx-api-testnet.gateio.ws", "api-testnet.gateapi.io"]),
};

const OFFICIAL_MAINNET_HOSTS: Record<ArbVenue, ReadonlySet<string>> = {
	binance: new Set(["fapi.binance.com"]),
	okx: new Set(["www.okx.com", "aws.okx.com"]),
	gate: new Set(["api.gateio.ws"]),
};

/** Strict URL parser validation preventing domain-suffix spoofing (`evil.com`) and credential-in-URL attacks (P0-2). */
function parseOfficialHttpsHost(endpointUrl: string): string | null {
	try {
		const u = new URL(String(endpointUrl || "").trim());
		if (u.protocol !== "https:") return null;
		if (u.username !== "" || u.password !== "" || u.port !== "") return null;
		return u.hostname.toLowerCase();
	} catch {
		return null;
	}
}

function isOfficialTestnetEndpoint(exchange: ArbVenue, endpointUrl: string, isSimulatedHeader?: boolean): boolean {
	const host = parseOfficialHttpsHost(endpointUrl);
	if (!host) return false;
	if (exchange === "okx" && !isSimulatedHeader) return false;
	return OFFICIAL_TESTNET_HOSTS[exchange]?.has(host) ?? false;
}

function isOfficialMainnetEndpoint(exchange: ArbVenue, endpointUrl: string, isSimulatedHeader?: boolean): boolean {
	const host = parseOfficialHttpsHost(endpointUrl);
	if (!host) return false;
	if (exchange === "okx" && isSimulatedHeader) return false;
	return OFFICIAL_MAINNET_HOSTS[exchange]?.has(host) ?? false;
}

export interface VerifyBindingOptions {
	environment: ArbExecMode;
	mainAccounts: readonly MainAccountIdentityDescriptor[];
	offlineManifestSigningKey?: string;
	nowMs?: number;
}

export interface BindingVerificationOutcome {
	admitted: boolean;
	admissionStatus: ArbAccountAdmissionStatus;
	identityKey: AccountIdentityKey;
	reasons: string[];
	expiresAt: number;
}

/**
 * Pure deterministic graded isolation evaluator.
 */
export function evaluateAccountBindingProof(
	proof: ArbAccountProofInput,
	options: VerifyBindingOptions,
): BindingVerificationOutcome {
	const now = options.nowMs ?? Date.now();
	const reasons: string[] = [];
	const identityKey = buildAccountIdentityKey(proof.exchange, proof.network, proof.tradingUid || "unknown", proof.marginDomain || "unknown");
	const proofTtlMs = Math.max(30_000, Math.min(24 * 3600_000, proof.proofTtlMs ?? DEFAULT_PROOF_TTL_MS));
	const expiresAt = proof.verifiedAt + proofTtlMs;

	if (options.environment === "off") {
		reasons.push("execution_mode_is_off");
	}
	if (options.environment === "paper") {
		reasons.push("paper_mode_disallows_signed_account_binding");
	}

	// Environment vs network strict lock (never mix testnet and mainnet!)
	if (options.environment === "testnet") {
		if (proof.network !== "testnet") reasons.push("testnet_mainnet_mix_forbidden");
		if (!isOfficialTestnetEndpoint(proof.exchange, proof.endpointUrl, proof.isSimulatedHeader)) {
			reasons.push(`non_official_testnet_endpoint:${proof.exchange}`);
		}
	}
	if (options.environment === "live") {
		if (proof.network !== "mainnet") reasons.push("live_requires_mainnet_network");
		if (!isOfficialMainnetEndpoint(proof.exchange, proof.endpointUrl, proof.isSimulatedHeader)) {
			reasons.push(`non_official_mainnet_endpoint:${proof.exchange}`);
		}
	}

	// Mandatory basic identifiers
	if (!proof.keyFingerprint || proof.keyFingerprint.trim().length < 16) {
		reasons.push("missing_or_weak_key_fingerprint");
	}
	if (!proof.tradingUid || !proof.tradingUid.trim()) {
		reasons.push("missing_trading_uid");
	}
	if (!proof.marginDomain || !proof.marginDomain.trim()) {
		reasons.push("missing_margin_domain");
	}

	// Proof freshness check
	if (!Number.isFinite(proof.verifiedAt) || proof.verifiedAt > now + 10_000 || now > expiresAt) {
		reasons.push("account_proof_expired_or_invalid_clock");
	}

	// Permission hygiene: least privilege (futures trade enabled, NOT read-only, withdrawals & internal transfers disabled)
	if (!proof.permissions || !proof.permissions.futuresTrade) {
		reasons.push("futures_trade_permission_missing");
	}
	if (proof.permissions?.readOnly) {
		reasons.push("read_only_key_cannot_trade");
	}
	if (proof.permissions?.enableWithdrawals) {
		reasons.push("withdraw_permission_must_be_disabled");
	}
	if (proof.permissions?.enableInternalTransfer) {
		reasons.push("internal_transfer_permission_must_be_disabled");
	}

	// Unified trading mode: hedge + cross required on all 3 venues
	if (proof.positionMode !== "hedge") {
		reasons.push(`position_mode_must_be_hedge:${proof.positionMode}`);
	}
	if (proof.marginMode !== "cross") {
		reasons.push(`margin_mode_must_be_cross:${proof.marginMode}`);
	}

	// Shared collateral exclusion (v2 Section 8.1 #4/#8/#10)
	if (proof.sharesCollateralWithMain) {
		reasons.push("shared_collateral_pool_with_main_forbidden");
	}

	// Live mode MUST have verified main-system identity registry for the same venue (fail-closed, P0-1)
	if (options.environment === "live") {
		const sameVenueMain = options.mainAccounts.filter((m) => m.exchange === proof.exchange && m.network === "mainnet");
		if (sameVenueMain.length === 0 || sameVenueMain.some((m) => !m.tradingUid?.trim() || !m.marginDomain?.trim())) {
			reasons.push("main_account_registry_missing_for_live");
		}
	}

	// Compare against ALL registered main-system accounts on the SAME venue (different venues may share numeric UIDs!)
	for (const main of options.mainAccounts) {
		if (main.exchange !== proof.exchange) continue;
		// Early reject: identical key fingerprint on same venue is NEVER allowed (even across networks for hygiene)
		if (main.keyFingerprint && proof.keyFingerprint && constantTimeEqualText(main.keyFingerprint, proof.keyFingerprint)) {
			reasons.push("key_fingerprint_collision_with_main");
		}
		if (main.network === proof.network) {
			if (main.tradingUid && proof.tradingUid && main.tradingUid.trim() === proof.tradingUid.trim()) {
				reasons.push("trading_uid_collision_with_main");
			}
			if (main.marginDomain && proof.marginDomain && main.marginDomain.trim() === proof.marginDomain.trim()) {
				reasons.push("margin_domain_collision_with_main");
			}
		}
	}

	// Live-mode extra institutional proof (Binance futures `/fapi/v2/account` lacks UID -> MUST require verified signed offline manifest!)
	if (options.environment === "live") {
		if (proof.proofSource === "testnet_endpoint_check") {
			reasons.push("live_cannot_use_testnet_proof_source");
		}
		if (proof.exchange === "binance") {
			if (!proof.signedOfflineManifest) {
				reasons.push("binance_live_requires_signed_offline_manifest");
			} else {
				const m = proof.signedOfflineManifest;
				const signingKey = options.offlineManifestSigningKey ?? process.env.ARB_OFFLINE_MANIFEST_SIGNING_KEY ?? "";
				if (!signingKey) {
					reasons.push("offline_manifest_signing_key_missing");
				} else {
					const expectedSig = signOfflineMainUidManifest(signingKey, {
						mainUid: m.mainUid,
						subUid: m.subUid,
						keyFingerprint: m.keyFingerprint,
						issuedAt: m.issuedAt,
						expiresAt: m.expiresAt,
					});
					if (!constantTimeEqualText(m.signatureHex, expectedSig)) {
						reasons.push("offline_manifest_signature_invalid");
					}
					if (m.subUid !== proof.tradingUid || !constantTimeEqualText(m.keyFingerprint, proof.keyFingerprint)) {
						reasons.push("offline_manifest_binding_mismatch");
					}
					if (now > m.expiresAt || m.issuedAt > now + 10_000) {
						reasons.push("offline_manifest_expired");
					}
					if (m.mainUid === m.subUid) {
						reasons.push("offline_manifest_sub_equals_main_uid");
					}
				}
			}
		}
	}

	const admitted = reasons.length === 0;
	return {
		admitted,
		admissionStatus: admitted ? "ADMITTED" : "UNVERIFIED",
		identityKey,
		reasons,
		expiresAt,
	};
}

/**
 * Persist or update an environment account binding (redacted: NEVER stores raw credentials).
 */
export async function upsertVerifiedAccountBinding(
	db: Pick<Client, "execute">,
	proof: ArbAccountProofInput,
	options: VerifyBindingOptions,
): Promise<{ record: ArbAccountBindingRecord; outcome: BindingVerificationOutcome }> {
	const outcome = evaluateAccountBindingProof(proof, options);
	// Enforce monotonic credentialGeneration (never allow rolling back to older credential generation, P2-3)
	const prevBinding = await getAccountBinding(db, options.environment, proof.exchange, options.nowMs ?? Date.now());
	const requestedGen = Math.max(1, Math.floor(proof.credentialGeneration));
	if (prevBinding && requestedGen < prevBinding.credentialGeneration) {
		throw new Error(`credential_generation_rollback_forbidden:prev=${prevBinding.credentialGeneration}:next=${requestedGen}`);
	}
	const nowIso = new Date(options.nowMs ?? Date.now()).toISOString();
	const bindingId = `ab_${proof.exchange}_${randomUUID().replace(/-/g, "").slice(0, 10)}`;

	await db.execute({
		sql: `INSERT INTO arb_environment_bindings (
			binding_id, environment, exchange, network, account_alias, identity_key,
			key_fingerprint, trading_uid, main_uid, margin_domain, credential_generation,
			proof_source, verified_at, expires_at, admission_status, admission_reasons_json, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(environment, exchange) DO UPDATE SET
			network = excluded.network,
			account_alias = excluded.account_alias,
			identity_key = excluded.identity_key,
			key_fingerprint = excluded.key_fingerprint,
			trading_uid = excluded.trading_uid,
			main_uid = excluded.main_uid,
			margin_domain = excluded.margin_domain,
			credential_generation = excluded.credential_generation,
			proof_source = excluded.proof_source,
			verified_at = excluded.verified_at,
			expires_at = excluded.expires_at,
			admission_status = excluded.admission_status,
			admission_reasons_json = excluded.admission_reasons_json,
			updated_at = excluded.updated_at`,
		args: [
			bindingId,
			options.environment,
			proof.exchange,
			proof.network,
			String(proof.accountAlias || `${proof.exchange}-sub`).slice(0, 48),
			outcome.identityKey,
			proof.keyFingerprint,
			proof.tradingUid,
			proof.mainUid ?? null,
			proof.marginDomain,
			Math.max(1, Math.floor(proof.credentialGeneration)),
			proof.proofSource,
			proof.verifiedAt,
			outcome.expiresAt,
			outcome.admissionStatus,
			JSON.stringify(outcome.reasons),
			nowIso,
		],
	});

	const loaded = await getAccountBinding(db, options.environment, proof.exchange, options.nowMs ?? Date.now());
	return { record: loaded!, outcome };
}

export async function getAccountBinding(
	db: Pick<Client, "execute">,
	environment: ArbExecMode,
	exchange: ArbVenue,
	nowMs = Date.now(),
): Promise<ArbAccountBindingRecord | null> {
	const res = await db.execute({
		sql: "SELECT * FROM arb_environment_bindings WHERE environment = ? AND exchange = ?",
		args: [environment, exchange],
	});
	const row = res.rows[0];
	if (!row) return null;
	return hydrateBindingRow(row, nowMs);
}

export async function listAccountBindings(
	db: Pick<Client, "execute">,
	environment: ArbExecMode,
	nowMs = Date.now(),
): Promise<ArbAccountBindingRecord[]> {
	const res = await db.execute({
		sql: "SELECT * FROM arb_environment_bindings WHERE environment = ? ORDER BY exchange ASC",
		args: [environment],
	});
	return res.rows.map((r) => hydrateBindingRow(r, nowMs));
}

/**
 * Re-validate all bindings when main-system account set changes (reverse invalidation per v2 Section 8.2).
 * Any binding colliding with the updated main-system accounts is downgraded to `RESTRICTED_NO_NEW_RISK`.
 */
export async function revalidateBindingsAgainstMainAccounts(
	db: Pick<Client, "execute">,
	environment: ArbExecMode,
	mainAccounts: readonly MainAccountIdentityDescriptor[],
	nowMs = Date.now(),
): Promise<{ downgraded: ArbVenue[] }> {
	// Query raw DB rows so even expired-in-memory ADMITTED rows receive persisted collision downgrade (P2-3)
	const rawRes = await db.execute({
		sql: "SELECT * FROM arb_environment_bindings WHERE environment = ? ORDER BY exchange ASC",
		args: [environment],
	});
	const downgraded: ArbVenue[] = [];
	const nowIso = new Date(nowMs).toISOString();
	for (const row of rawRes.rows) {
		const exchange = String(row.exchange) as ArbVenue;
		const network = String(row.network) as "testnet" | "mainnet";
		const keyFp = String(row.key_fingerprint);
		const tradingUid = String(row.trading_uid);
		const marginDomain = String(row.margin_domain);
		const rawStatus = String(row.admission_status) as ArbAccountAdmissionStatus;
		let existingReasons: string[] = [];
		try { existingReasons = JSON.parse(String(row.admission_reasons_json || "[]")); } catch {}

		const collisions: string[] = [];
		for (const m of mainAccounts) {
			if (m.exchange !== exchange) continue;
			if (m.keyFingerprint && constantTimeEqualText(m.keyFingerprint, keyFp)) {
				collisions.push("key_fingerprint_collision_with_main");
			}
			if (m.network === network) {
				if (m.tradingUid && m.tradingUid.trim() === tradingUid.trim()) {
					collisions.push("trading_uid_collision_with_main");
				}
				if (m.marginDomain && m.marginDomain.trim() === marginDomain.trim()) {
					collisions.push("margin_domain_collision_with_main");
				}
			}
		}
		if (collisions.length > 0 && rawStatus === "ADMITTED") {
			downgraded.push(exchange);
			const nextReasons = [...new Set([...existingReasons, ...collisions])];
			await db.execute({
				sql: `UPDATE arb_environment_bindings
					SET admission_status = 'RESTRICTED_NO_NEW_RISK', admission_reasons_json = ?, updated_at = ?
					WHERE environment = ? AND exchange = ?`,
				args: [JSON.stringify(nextReasons), nowIso, environment, exchange],
			});
		}
	}
	return { downgraded };
}

function hydrateBindingRow(row: Record<string, unknown>, nowMs: number): ArbAccountBindingRecord {
	const expiresAt = Number(row.expires_at);
	let admissionStatus = String(row.admission_status) as ArbAccountAdmissionStatus;
	let reasons: string[] = [];
	try {
		reasons = JSON.parse(String(row.admission_reasons_json || "[]"));
	} catch {
		reasons = [];
	}
	// Expired proof automatically degrades admission to RESTRICTED_NO_NEW_RISK (blocks new risk while keeping de-risking!)
	if (admissionStatus === "ADMITTED" && nowMs > expiresAt) {
		admissionStatus = "RESTRICTED_NO_NEW_RISK";
		if (!reasons.includes("account_proof_expired")) reasons.push("account_proof_expired");
	}
	return {
		bindingId: String(row.binding_id),
		environment: String(row.environment) as ArbExecMode,
		exchange: String(row.exchange) as ArbVenue,
		network: String(row.network) as "testnet" | "mainnet",
		accountAlias: String(row.account_alias),
		identityKey: String(row.identity_key) as AccountIdentityKey,
		keyFingerprint: String(row.key_fingerprint),
		tradingUid: String(row.trading_uid),
		mainUid: row.main_uid != null ? String(row.main_uid) : null,
		marginDomain: String(row.margin_domain),
		credentialGeneration: Number(row.credential_generation),
		proofSource: String(row.proof_source),
		verifiedAt: Number(row.verified_at),
		expiresAt,
		admissionStatus,
		admissionReasons: reasons,
		updatedAt: String(row.updated_at),
	};
}
