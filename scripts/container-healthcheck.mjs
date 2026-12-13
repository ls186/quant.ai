// Liveness only: trading pauses and account halts must not trigger container restart loops.
const port=Number(process.env.PORT || 3100);
try {
  if(!Number.isInteger(port)||port<1||port>65535)throw new Error('invalid_port');
  const response=await fetch(`http://127.0.0.1:${port}/api/healthz`,{signal:AbortSignal.timeout(5000),redirect:'error'});
  if(!response.ok)throw new Error('unhealthy_status');
  const body=await response.json();
  process.exitCode=body.ok===true&&body.success===true?0:1;
} catch {
  process.exitCode=1;
}
