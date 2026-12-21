import React, {useEffect, useRef, useState} from "react";
import {createRoot} from "react-dom/client";

function useWidth(ref) {
  const [width, setWidth] = useState(700);
  useEffect(() => {
    const el = ref.current;
    const update = () => setWidth(Math.max(1, Math.round(el.getBoundingClientRect().width)));
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return width;
}

const shortDate = new Intl.DateTimeFormat("ru-RU", {day:"numeric", month:"short", timeZone:"Europe/Moscow"});
const fullDate = new Intl.DateTimeFormat("ru-RU", {day:"numeric", month:"long", year:"numeric", timeZone:"Europe/Moscow"});
function dateLabel(value, full=false) {
  return Number.isFinite(Number(value)) && value != null ? (full ? fullDate : shortDate).format(new Date(Number(value))).replace(/\.$/,"") : "—";
}
function callCount(n) {
  const last=n%10, lastTwo=n%100;
  return n+" "+(lastTwo>=11&&lastTwo<=14?"звонков":last===1?"звонок":last>=2&&last<=4?"звонка":"звонков");
}

function WeeklyChart({weeks}) {
  const ref = useRef(null);
  const svgRef = useRef(null);
  const [active, setActive] = useState(null);
  const width = useWidth(ref);
  const height = width < 600 ? 220 : 280;
  const left = 38, right = 18, top = 23, bottom = 40;
  const base = height-bottom;
  const x = i => weeks.length <= 1 ? (left+width-right)/2 : left+i*(width-left-right)/(weeks.length-1);
  const y = n => top+(base-top)*(1-Math.max(0,Math.min(100,n))/100);
  const points = weeks.map((w,i) => w.score == null || !Number.isFinite(Number(w.score)) ? null : {x:x(i), y:y(Number(w.score)), score:Number(w.score), i, from:w.from, calls:Number(w.calls)||0}).filter(Boolean);
  const path = ps => ps.map((p,i) => (i ? "L" : "M")+p.x.toFixed(2)+" "+p.y.toFixed(2)).join(" ");
  const selected = active == null ? null : {
    x:x(active), y:points.find(p=>p.i===active)?.y ?? top+35,
    score:weeks[active]?.score, from:weeks[active]?.from, calls:Number(weeks[active]?.calls)||0
  };
  const labelStep = Math.max(1,Math.ceil(weeks.length*68/Math.max(1,width-left-right)));
  function selectAt(event) {
    const rect=svgRef.current.getBoundingClientRect();
    const px=(event.clientX-rect.left)*width/rect.width;
    const nearest=weeks.reduce((best,_,i)=>Math.abs(x(i)-px)<Math.abs(x(best)-px)?i:best,0);
    setActive(nearest);
  }
  function navigate(event,p) {
    const index=points.findIndex(q=>q.i===p.i);
    if(event.key==="ArrowRight"||event.key==="ArrowLeft") {
      event.preventDefault();
      const next=Math.max(0,Math.min(weeks.length-1,p.i+(event.key==="ArrowRight"?1:-1)));
      setActive(next);
      svgRef.current.querySelector(`[data-point="${next}"]`)?.focus();
    } else if(event.key==="Escape") setActive(null);
  }
  return <section className="card dashboard-trend">
    <div className="ch"><h2>Средняя оценка по неделям</h2><span className="hint">из 100</span></div>
    <div className="dashboard-trend-plot">
      <div className="dashboard-trend-canvas" ref={ref}>
      {!points.length ? <div className="empty">Нет звонков за выбранный период</div> :
      <svg ref={svgRef} viewBox={`0 0 ${width} ${height}`} role="group" aria-label="Динамика средней оценки по неделям"
        onPointerMove={selectAt} onPointerDown={selectAt} onPointerLeave={()=>setActive(null)}>
        {[0,25,50,75,100].map(n => <g key={n}>
          <path d={`M${left} ${y(n)} H${width-right}`} stroke="var(--line)" strokeDasharray="4 5"/>
          <text x="0" y={y(n)+4} fill="var(--ink3)" fontSize="12">{n}</text>
        </g>)}
        {points.length > 1 && <g>
          <path className="dashboard-trend-area" d={path(points)+` L${points[points.length-1].x} ${base} L${points[0].x} ${base} Z`} fill="var(--acc)" opacity=".09"/>
          <path className="dashboard-trend-line" pathLength="1" d={path(points)} fill="none" stroke="var(--acc)" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"/>
        </g>}
        {weeks.map((w,i)=> (i===0 || i===weeks.length-1 || (i%labelStep===0 && x(weeks.length-1)-x(i)>55 && x(i)-x(0)>45)) &&
          <text key={i} x={x(i)} y={height-8} textAnchor={i===0?"start":i===weeks.length-1?"end":"middle"} fill="var(--ink3)" fontSize="11">{dateLabel(w.from)}</text>)}
        {selected && <path d={`M${selected.x} ${top} V${base}`} stroke="var(--acc)" strokeDasharray="4 4" opacity=".7" pointerEvents="none"/>}
        {points.map((p,i) => <g key={p.i} className="dashboard-trend-point" style={{animationDelay:`${180+i*85}ms`}}
          data-point={p.i} tabIndex="0" role="button" aria-label={dateLabel(p.from,true)+", "+p.score+" из 100, "+callCount(p.calls)}
          onFocus={()=>setActive(p.i)} onBlur={()=>setActive(null)} onKeyDown={e=>navigate(e,p)}>
          <circle cx={p.x} cy={p.y} r="12" fill="transparent"/>
          {active===p.i && <circle cx={p.x} cy={p.y} r="9" fill="var(--acc)" opacity=".2"/>}
          <circle cx={p.x} cy={p.y} r={active===p.i?5.5:4.5} fill="var(--acc)" stroke="var(--card)" strokeWidth="2"/>
          <text x={p.x} y={p.y-11} textAnchor="middle" fill="var(--ink2)" fontSize="12">{p.score}</text>
        </g>)}
        {weeks.map((w,i) => w.score == null && <g key={i} data-point={i} tabIndex="0" role="button"
          aria-label={dateLabel(w.from,true)+", нет звонков за неделю"} onFocus={()=>setActive(i)} onBlur={()=>setActive(null)}
          onKeyDown={e=>navigate(e,{i})}>
          <rect x={x(i)-12} y={top} width="24" height={base-top} fill="transparent"/>
        </g>)}
      </svg>}
      {selected && <div className="dashboard-trend-tooltip" role="status" style={{
        left:Math.max(4,Math.min(width-168,selected.x+12)),
        top:Math.max(2,Math.min(height-95,selected.y-85))
      }}>
        <strong>С {dateLabel(selected.from,true)}</strong>
        {selected.score == null ? <span>Нет звонков за неделю</span> : <>
          <span>Средняя оценка <b>{selected.score+" / 100"}</b></span>
          <span>{callCount(selected.calls)}</span>
        </>}
      </div>}
      </div>
    </div>
  </section>;
}

export function mountWeeklyChart(el,weeks) {
  const root = createRoot(el);
  root.render(<WeeklyChart weeks={Array.isArray(weeks) ? weeks : []}/>);
  return () => root.unmount();
}
