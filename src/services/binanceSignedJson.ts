const identifierKeys = new Set(["id", "orderId", "algoId", "actualOrderId", "tradeId", "tranId"]);

/** Preserve int64 identifiers from signed responses before JSON.parse can round them. */
export function parseBinanceSignedJson(text: string): any {
  // Match complete string tokens, so JSON-like text inside an error/message stays intact.
  const identifierIntegers = /("(?:[^"\\]|\\[\s\S])*")([ \t\r\n]*:[ \t\r\n]*(-?(?:0|[1-9]\d*))(?=[ \t\r\n]*[,}]))?/g;
  return JSON.parse(text.replace(identifierIntegers, (token, key: string, suffix?: string, digits?: string) => {
    if (suffix === undefined || digits === undefined) return token;
    const name: string = JSON.parse(key);
    if (!identifierKeys.has(name) || (name !== "tranId" && Number.isSafeInteger(Number(digits)))) return token;
    return key + suffix.slice(0, -digits.length) + '"' + digits + '"';
  }));
}
