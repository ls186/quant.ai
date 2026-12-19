/** A definitive exchange rejection: this submission created no new protection order. */
export class ProtectiveStopAlreadyExistsError extends Error {
  constructor(source = "OKX 51088") { super(`${source}：已有同方向全仓止盈止损单，需核对原单`); this.name = "ProtectiveStopAlreadyExistsError"; }
}

/** Exchange rejected the stop before creating an order because its trigger was already crossed. */
export class ProtectiveStopTriggerCrossedError extends Error {
  constructor(code: string = "51304") {
    const label = code === "51302" || code === "51304" ? `OKX ${code}` : code;
    super(`${label}：标记价已越过止损触发价`);
    this.name = "ProtectiveStopTriggerCrossedError";
  }
}

/** Exchange explicitly rejected this protective submission because the position was absent. */
export class ProtectiveStopPositionMissingError extends Error {
  constructor(source = "OKX 51023") { super(`${source}：保护委托提交时仓位不存在`); this.name = "ProtectiveStopPositionMissingError"; }
}
