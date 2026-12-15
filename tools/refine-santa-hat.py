from pathlib import Path
from PIL import Image,ImageDraw,ImageFilter
import numpy as np
import math
src=Image.open("web/assets/santa-hat-03.webp").convert("RGBA")
a=np.asarray(src).astype(float)
S=24
sx=23/244
sy=sx
left=8.5
W,H=44*S,32*S
out=np.zeros((H,W,4),dtype=np.uint8)
edge=[]
for x in range(245):
    edge.append(max((y for y in range(209) if a[y,x,3]>150),default=0))
edge=np.array(edge,dtype=float)
edge=np.array([np.median(edge[max(0,x-3):min(245,x+4)]) for x in range(245)])
# Premultiply before interpolation to keep the fur edges clean.
a[:,:,:3]*=a[:,:,3:4]/255
for u in range(W):
    x=((u+.5)/S-left)/sx
    if not 0<=x<330: continue
    ix=min(328,int(x)); f=x-ix
    if x<245:
        e=float(np.interp(x,np.arange(245),edge))
        dx=max(-11.5,min(11.5,(left+x*sx)-20))
        target=26-math.sqrt(14**2-dx**2)+1.2
        delta=target-e*sy
    else:
        dx=11.5
        delta=(26-math.sqrt(14**2-dx**2)+1.2-edge[-1]*sy)
        e=edge[-1]
    yy=np.arange(H,dtype=float)/S
    lo=np.zeros(H); hi=np.full(H,209.)
    for _ in range(18):
        mid=(lo+hi)/2
        t=np.clip(mid/max(e,1),0,1)
        mapped=mid*sy+delta*(t*t*(3-2*t))
        lo=np.where(mapped<yy,mid,lo); hi=np.where(mapped>=yy,mid,hi)
    v=(lo+hi)/2
    iy=np.minimum(v.astype(int),207); g=(v-iy)[:,None]
    col=(1-f)*((1-g)*a[iy,ix]+g*a[iy+1,ix])+f*((1-g)*a[iy,ix+1]+g*a[iy+1,ix+1])
    col[:,:3]/=np.maximum(col[:,3:4]/255,1e-8)
    col[(yy>209*sy+delta) | (col[:,3]<2)]=0
    if x<245:
        col[yy > target + .18] = 0
    out[:,u]=np.clip(col,0,255).astype('uint8')
hat=Image.fromarray(out)
hat.save("web/assets/santa-hat-refined.webp",quality=96,method=6)
