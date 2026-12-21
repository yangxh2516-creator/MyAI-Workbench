import type { TaskPlan } from "@myai/shared/contracts";

// The plan schema requires prerequisites to precede their dependants.
// A row is the earliest stage a step can reach, independent of its run status.
export function dependencyRows(steps: readonly Pick<TaskPlan["steps"][number],"id"|"depends_on">[]) {
  const positions = new Map(steps.map((step, i) => [step.id, i]));
  const rows: number[][] = [];
  const depths: number[] = [];
  const nodes = steps.map((step, i) => {
    const parents = step.depends_on.map(id => positions.get(id)!);
    const depth = Math.max(-1, ...parents.map(parent => depths[parent]!)) + 1;
    depths.push(depth);
    const row = rows[depth] ??= [];
    row.push(i);
    return { parents, depth };
  });
  // Keep each branch close to its parents even when draft order interleaves siblings.
  const centers: number[] = [];
  for (const row of rows) {
    const anchor = (i: number) => {
      const parents = nodes[i]!.parents;
      return parents.reduce((sum, p) => sum + centers[p]!, 0) / (parents.length || 1);
    };
    row.sort((a,b) => anchor(a) - anchor(b));
    row.forEach((i, j) => { centers[i] = (j + .5) * 1000 / row.length; });
  }
  return { nodes, rows, centers };
}

// Keep logical levels intact. Splitting a wide level changes only coordinates,
// never prerequisites, step order, eligibility or branch colors.
export function fitDependencyRows(graph:ReturnType<typeof dependencyRows>,width:number) {
  const capacity=Math.max(1,Math.floor(width/108));
  if (!width || graph.rows.every(row=>row.length<=capacity)) return graph;
  const rows:number[][]=[];
  const nodes=graph.nodes.map(node=>({...node}));
  const centers:number[]=[];
  for (const level of graph.rows) {
    const lines=Math.ceil(level.length/capacity);
    let start=0;
    for(let line=0;line<lines;line++) {
      const end=Math.ceil((line+1)*level.length/lines);
      const row=level.slice(start,end);
      row.forEach((i,col)=>{
        nodes[i]!.depth=rows.length;
        centers[i]=(col+.5)*1000/row.length;
      });
      rows.push(row);
      start=end;
    }
  }
  return {nodes,rows,centers};
}

export const nodeHeight = 126;
export const rowGap = 36;

// The SVG shares a normalized horizontal axis with the equal-width grid cells.
// Long edges bypass all intermediate rows via reserved margins.
export function dependencyPath(graph: ReturnType<typeof dependencyRows>, from: number, to: number) {
  const x = graph.centers[from]!, end = graph.centers[to]!;
  const pitch = nodeHeight + rowGap;
  const y = graph.nodes[from]!.depth * pitch + nodeHeight;
  const bottom = graph.nodes[to]!.depth * pitch;
  if (bottom - y === rowGap) {
    const mid = y + rowGap / 2;
    return `M${x},${y} C${x},${mid+8} ${end},${mid-8} ${end},${bottom}`;
  }
  const side = x + end <= 1000 ? 0 : 1000;
  const bend = side === 0 ? 18 : -18;
  return `M${x},${y} q0,12 ${-bend},12 H${side+bend} q${-bend},0 ${-bend},8 V${bottom-20} q0,8 ${bend},8 H${end-bend} q${bend},0 ${bend},12`;
}

// Route around intervening nodes. An early bend in a depth-first layout
// can pass through the avatar of a different branch and imply a false edge.
export function railPath(xs:number[],from:number,to:number,gap:number,late=false) {
  const a=xs[from]!,b=xs[to]!;
  const top=(from+.5)*gap, bottom=(to+.5)*gap;
  const move="M"+a+","+top;
  const between=xs.slice(from+1,to);
  const before=between.includes(a),after=between.includes(b);
  if (before && after) {
    const side=2;
    return move+` C${a},${top+24} ${side},${top+15} ${side},${top+32} V${bottom-32} C${side},${bottom-15} ${b},${bottom-24} ${b},${bottom}`;
  }
  if (a===b) return move+" V"+bottom;
  const bend=Math.min(46,gap);
  return after || (late && !before)
    ? move+` V${bottom-bend} C${a},${bottom-21} ${b},${bottom-27} ${b},${bottom}`
    : move+` C${a},${top+27} ${b},${top+21} ${b},${top+bend} V${bottom}`;
}
