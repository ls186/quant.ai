/** Share one account read within one submission check. Create again at every boundary, including beforeSend. */
export function submissionAccountRead<T>(read:()=>Promise<T>):()=>Promise<T> {
  let snapshot:Promise<T>|undefined;
  return ()=>snapshot??=read();
}
