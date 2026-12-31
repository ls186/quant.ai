export class ArbExecError extends Error {
	readonly status: 400 | 401 | 403 | 404 | 409 | 422 | 429 | 503;
	readonly code: string;
	constructor(message: string, status: 400 | 401 | 403 | 404 | 409 | 422 | 429 | 503, code: string) {
		super(message);
		this.status = status;
		this.code = code;
	}
}
