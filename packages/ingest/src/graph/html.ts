// graph.html: self-contained interactive view (canvas force layout, search, community colors).
import type { Communities } from "./cluster.ts";
import { nodeCommunityMap } from "./cluster.ts";
import type { Graph } from "./graph.ts";

const esc = (s: string) => s.replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026");

export function toHtml(G: Graph, communities: Communities, labels: Map<number, string>, limit = 5000): string {
  const nc = nodeCommunityMap(communities);
  let ids = [...G.nodes.keys()];
  if (ids.length > limit) ids = ids.sort((a, b) => G.degree(b) - G.degree(a)).slice(0, limit);
  const keep = new Set(ids);
  const index = new Map(ids.map((id, i) => [id, i]));
  const nodes = ids.map((id) => {
    const a = G.nodes.get(id)!;
    return {
      id,
      l: String(a.label ?? id),
      c: nc.get(id) ?? -1,
      f: String(a.source_file ?? ""),
      s: String(a.source_location ?? ""),
      d: G.degree(id),
    };
  });
  const links: [number, number, string][] = [];
  for (const [u, v, d] of G.edges())
    if (keep.has(u) && keep.has(v))
      links.push([index.get(String(d._src ?? u))!, index.get(String(d._tgt ?? v))!, String(d.relation ?? "")]);
  const data = esc(JSON.stringify({ nodes, links, labels: Object.fromEntries(labels) }));
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>graphify</title>
<style>
html,body{margin:0;height:100%;background:#0f1115;color:#d7dae0;font:13px system-ui,sans-serif;overflow:hidden}
#bar{position:fixed;top:8px;left:8px;z-index:2;display:flex;gap:8px;align-items:center}
#q{background:#1a1d24;color:inherit;border:1px solid #333;border-radius:4px;padding:4px 8px;width:260px}
#info{position:fixed;right:8px;top:8px;max-width:360px;background:#1a1d24e0;border:1px solid #333;border-radius:6px;padding:8px;display:none;white-space:pre-wrap}
canvas{display:block}
</style></head><body>
<div id="bar"><input id="q" placeholder="search nodes…"><span id="stat"></span></div>
<div id="info"></div><canvas id="c"></canvas>
<script>
const D=${data};
const cv=document.getElementById('c'),cx=cv.getContext('2d');let W,H;
function rs(){W=cv.width=innerWidth*devicePixelRatio;H=cv.height=innerHeight*devicePixelRatio;cv.style.width=innerWidth+'px';cv.style.height=innerHeight+'px'}rs();onresize=rs;
const N=D.nodes,L=D.links;document.getElementById('stat').textContent=N.length+' nodes · '+L.length+' edges';
const col=c=>c<0?'#888':'hsl('+((c*137.508)%360)+',65%,60%)';
N.forEach((n,i)=>{const a=i*2.399,r=10*Math.sqrt(i);n.x=Math.cos(a)*r;n.y=Math.sin(a)*r;n.vx=0;n.vy=0});
const adj=N.map(()=>[]);L.forEach(([a,b])=>{adj[a].push(b);adj[b].push(a)});
let tx=0,ty=0,k=1,sel=-1,hits=new Set(),alpha=1;
function tick(){if(alpha<0.005)return;alpha*=0.985;const n=N.length;
 for(let i=0;i<n;i++){const p=N[i];for(let j=i+1;j<n;j+=n>1500?7:1){const q=N[j];let dx=p.x-q.x,dy=p.y-q.y,d2=dx*dx+dy*dy+0.01;if(d2>90000)continue;const f=60*alpha/d2;p.vx+=dx*f;p.vy+=dy*f;q.vx-=dx*f;q.vy-=dy*f}}
 for(const [a,b] of L){const p=N[a],q=N[b];const dx=q.x-p.x,dy=q.y-p.y,d=Math.sqrt(dx*dx+dy*dy)||1,f=(d-40)*0.02*alpha;p.vx+=dx/d*f;p.vy+=dy/d*f;q.vx-=dx/d*f;q.vy-=dy/d*f}
 for(const p of N){p.vx-=p.x*0.002*alpha;p.vy-=p.y*0.002*alpha;p.x+=p.vx;p.y+=p.vy;p.vx*=0.6;p.vy*=0.6}}
function draw(){tick();cx.setTransform(1,0,0,1,0,0);cx.clearRect(0,0,W,H);cx.setTransform(k*devicePixelRatio,0,0,k*devicePixelRatio,W/2+tx,H/2+ty);
 cx.lineWidth=0.5/k;cx.strokeStyle='#ffffff22';cx.beginPath();for(const [a,b] of L){cx.moveTo(N[a].x,N[a].y);cx.lineTo(N[b].x,N[b].y)}cx.stroke();
 if(sel>=0){cx.strokeStyle='#ffd166';cx.lineWidth=1.5/k;cx.beginPath();for(const b of adj[sel]){cx.moveTo(N[sel].x,N[sel].y);cx.lineTo(N[b].x,N[b].y)}cx.stroke()}
 for(let i=0;i<N.length;i++){const p=N[i],r=2+Math.sqrt(p.d);cx.fillStyle=hits.size&&!hits.has(i)?'#444':col(p.c);cx.beginPath();cx.arc(p.x,p.y,r,0,7);cx.fill();
  if(k>1.5||p.d>8||hits.has(i)||i===sel){cx.fillStyle='#d7dae0';cx.font=(11/k)+'px sans-serif';cx.fillText(p.l,p.x+r+1,p.y+3)}}
 requestAnimationFrame(draw)}draw();
let drag=null;cv.onmousedown=e=>{drag=[e.clientX,e.clientY,tx,ty,e.clientX,e.clientY]};
onmouseup=e=>{if(drag&&Math.abs(e.clientX-drag[4])+Math.abs(e.clientY-drag[5])<4)pick(e);drag=null};
onmousemove=e=>{if(drag){tx=drag[2]+(e.clientX-drag[0])*devicePixelRatio;ty=drag[3]+(e.clientY-drag[1])*devicePixelRatio}};
cv.onwheel=e=>{e.preventDefault();const f=e.deltaY<0?1.15:1/1.15;const mx=e.clientX*devicePixelRatio-W/2,my=e.clientY*devicePixelRatio-H/2;tx=mx-(mx-tx)*f;ty=my-(my-ty)*f;k*=f};
function pick(e){const x=((e.clientX*devicePixelRatio-W/2-tx)/k)/devicePixelRatio,y=((e.clientY*devicePixelRatio-H/2-ty)/k)/devicePixelRatio;let b=-1,bd=1e9;N.forEach((p,i)=>{const d=(p.x-x)**2+(p.y-y)**2;if(d<bd){bd=d;b=i}});
 sel=bd<400/k?b:-1;const info=document.getElementById('info');if(sel<0){info.style.display='none';return}const p=N[sel];
 info.style.display='block';info.textContent=p.l+'\\n'+p.id+'\\n'+p.f+' '+p.s+'\\ncommunity: '+(D.labels[p.c]??p.c)+'\\ndegree: '+p.d+'\\n\\n'+adj[sel].slice(0,30).map(i=>'· '+N[i].l).join('\\n')}
document.getElementById('q').oninput=e=>{const t=e.target.value.toLowerCase();hits=new Set();if(t)N.forEach((p,i)=>{if(p.l.toLowerCase().includes(t)||p.id.includes(t))hits.add(i)})};
</script></body></html>
`;
}
