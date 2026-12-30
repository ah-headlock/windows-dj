// drum + bass + chord loops with known tempo
export function synth({bpm,secs,offset=0.2,sr=44100,key=0,drift=0,seed=1,kickOnly=false}){
  const n=Math.floor(secs*sr),x=new Float32Array(n);let r=seed;const rnd=()=>{r=(r*1103515245+12345)&0x7fffffff;return r/0x3fffffff-1};
  const beats=[];let t=offset,b=0;while(t<secs){beats.push(t);t+=60/(bpm*(1+drift*Math.sin(b/40)));b++}
  const add=(t,d,f)=>{const s=Math.round(t*sr);for(let i=0;i<d*sr&&s+i<n;i++)x[s+i]+=f(i/sr)};
  const ch=[0,-4,3,-2];
  beats.forEach((t,i)=>{const T=60/bpm,k=i%4;
    if(k==0||k==2)add(t,.25,u=>.8*Math.exp(-u*14)*Math.sin(2*Math.PI*(50*u+ 6*(1-Math.exp(-u*30)))));
    if(kickOnly)return;
    if(k==1||k==3)add(t,.18,u=>.4*Math.exp(-u*22)*(rnd()+.6*Math.sin(2*Math.PI*190*u)));
    for(const o of[0,.5])add(t+o*T,.04,u=>.13*Math.exp(-u*90)*rnd());
    const root=110*2**((key+ch[(i>>2)%4])/12);
    add(t+T/2,T*.45,u=>.2*Math.sin(2*Math.PI*root/2*u)*Math.min(1,u*200)*Math.min(1,(T*.45-u)*200));
    if(k==0)for(const m of[0,3,7])add(t,T*4,u=>.05*Math.sin(2*Math.PI*root*2*2**(m/12)*u)*Math.min(1,u*50)*Math.min(1,Math.max(0,(T*4-u)*50)));
  });return{x,beats};}
