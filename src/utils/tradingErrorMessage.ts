/** Error text may contain a signed URL. Redact before logging or persisting it. */
export function tradingErrorMessage(error:unknown,extraSecrets:readonly string[]=[]):string {
  let message=error instanceof Error?error.message:String(error);
  message=message.replace(/https?:\/\/[^\s"'<>]+/gi,url=>{
    try{const parsed=new URL(url);return `${parsed.origin}${parsed.pathname}`;}
    catch{return "[redacted-url]";}
  });
  message=message.replace(/((?:signature|api[-_]?key|secret|token|password|passphrase)["']?\s*[:=]\s*)[^\s,;&}]+/gi,"$1[redacted]");
  const secrets=[...extraSecrets,...Object.entries(process.env).filter(([key])=>/(?:KEY|SECRET|TOKEN|PASSWORD|PASSPHRASE)/i.test(key)).map(([,value])=>value||"")];
  for(const value of [...new Set(secrets.filter(Boolean))].sort((a,b)=>b.length-a.length))message=message.replaceAll(value,"[redacted]");
  return message.slice(0,2000);
}
