import type { View } from "./contracts";

export function compareViews(expected:View, actual:View):string[]{
  const diff=new Set<string>();
  for(const key of ["scope","batchId","route","budgetMs","status"] as const)
    if(expected[key]!==actual[key]) diff.add(key);
  const index=(v:View)=>{
    const counts=new Map<string,number>();
    return new Map(v.items.map(row=>{
      const n=counts.get(row.symbol)??0;
      counts.set(row.symbol,n+1);
      return [row.symbol+"#"+n,row] as const;
    }));
  };
  const a=index(expected), b=index(actual);
  for(const [id,row] of a) {
    const other=b.get(id);
    if(!other){ diff.add("missing:"+row.symbol); continue; }
    if(row.assembledAt!==other.assembledAt||row.timestamp!==other.timestamp || row.lastRestUpdate!==other.lastRestUpdate || row.lastWsUpdate!==other.lastWsUpdate) diff.add("time");
    if(JSON.stringify(row.sources)!==JSON.stringify(other.sources)) diff.add("sources");
    for(const key of ["price","bid","ask","volume5m","volumeAvg5m"] as const)
      if(!Object.is(row[key],other[key])) diff.add("quote");
  }
  for(const [id,row] of b) if(!a.has(id)) diff.add("added:"+row.symbol);
  const common=[...b.keys()].filter(k=>a.has(k));
  if([...a.keys()].filter(k=>b.has(k)).some((id,i)=>id!==common[i])) diff.add("order");
  return [...diff];
}
