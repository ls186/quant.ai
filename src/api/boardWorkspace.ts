import { createHash } from "node:crypto";
import type { Client } from "@libsql/client";
import type { Context, Hono } from "hono";
import { createBoardStorage } from "../services/marketBoards/boardStorage";
import { createArbPaperRoutes } from "./arbPaperRoutes";
import { createArbProxyRoutes } from "./arbProxyRoutes";
import { createBoardResearchRoutes } from "./boardResearchRoutes";
import { createMarketBoardRoutes } from "./marketBoardRoutes";

interface DashboardWorkspace {
	tradingDb: Pick<Client, "execute">;
	authorize: (c: Context) => Response | undefined;
	sessionOf: (c: Context) => string | undefined;
	extraBusy?: () => boolean;
	boardDb?: Pick<Client, "execute">;
}

// The dashboard has one administrator, with password and linked Google sign-in.
// Session renewal must preserve the workspace. Only the execution audit actor is session-specific.
export function registerBoardWorkspaceRoutes(app: Hono, deps: DashboardWorkspace) {
	const { tradingDb, authorize } = deps;
	const boardDb = deps.boardDb ?? createBoardStorage();
	const resolvePrincipalKey = () => "dashboard-admin";
	app.route("/api/market-boards", createMarketBoardRoutes(tradingDb, authorize, {
		boardDb, resolvePrincipalKey, sharedDashboardWorkspace: true,
	}));
	app.route("/api/board-research", createBoardResearchRoutes(boardDb, authorize, {
		tradingDb, resolvePrincipalKey, runDeps: { extraBusy: deps.extraBusy },
	}));
	app.route("/api/arb-paper", createArbPaperRoutes(authorize, { resolvePrincipalKey }));
	app.route("/api/arb", createArbProxyRoutes(authorize, {
		resolveActor(c) {
			const session = deps.sessionOf(c);
			if (!session) throw new Error("缺少已验证的会话");
			return `dashboard-admin:${createHash("sha256").update(session).digest("hex").slice(0, 24)}`;
		},
	}));
}
