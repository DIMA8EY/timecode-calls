import React, {useEffect, useRef, useState} from "react";
import {createRoot} from "react-dom/client";

function useWidth(ref) {
  const [width, setWidth] = useState(700);
  useEffect(() => {
    const el = ref.current;
    const update = () => setWidth(Math.max(260, Math.round(el.clientWidth - parseFloat(getComputedStyle(el).paddingLeft) - parseFloat(getComputedStyle(el).paddingRight))));
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return width;
}

function WeeklyChart({weeks}) {
  const ref = useRef(null);
  const width = useWidth(ref);
  const height = width < 600 ? 210 : 270;
  const left = 38, right = 18, top = 23, bottom = 35;
  const base = height-bottom;
  const x = i => weeks.length <= 1 ? (left+width-right)/2 : left+i*(width-left-right)/(weeks.length-1);
  const y = n => top+(base-top)*(1-Math.max(0,Math.min(100,n))/100);
  const points = weeks.map((w,i) => w.score == null || !Number.isFinite(Number(w.score)) ? null : {x:x(i), y:y(Number(w.score)), score:Number(w.score), i}).filter(Boolean);
  const segments = [];
  points.forEach(p => {
    const prev = segments[segments.length-1];
    if (prev && p.i === prev[prev.length-1].i+1) prev.push(p);
    else segments.push([p]);
  });
  const path = ps => ps.map((p,i) => (i ? "L" : "M")+p.x.toFixed(2)+" "+p.y.toFixed(2)).join(" ");
  return <section className="card dashboard-trend">
    <div className="ch"><h2>Средняя оценка по неделям</h2><span className="hint">из 100</span></div>
    <div className="dashboard-trend-plot" ref={ref}>
      {!points.length ? <div className="empty">Пока мало данных для графика</div> :
      <svg viewBox={`0 0 ${width} ${height}`} role="img" aria-label="Динамика средней оценки по неделям">
        {[0,25,50,75,100].map(n => <g key={n}>
          <path d={`M${left} ${y(n)} H${width-right}`} stroke="var(--line)" strokeDasharray="4 5"/>
          <text x="0" y={y(n)+4} fill="var(--ink3)" fontSize="12">{n}</text>
        </g>)}
        {segments.map((ps,i) => ps.length > 1 && <g key={i}>
          <path className="dashboard-trend-area" d={path(ps)+` L${ps[ps.length-1].x} ${base} L${ps[0].x} ${base} Z`} fill="var(--acc)" opacity=".09"/>
          <path className="dashboard-trend-line" pathLength="1" d={path(ps)} fill="none" stroke="var(--acc)" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"/>
        </g>)}
        {segments.slice(1).map((ps,i) => <path key={i} d={path([segments[i][segments[i].length-1],ps[0]])} fill="none" stroke="var(--acc)" strokeWidth="2" strokeDasharray="5 5" opacity=".65"/>)}
        {points.map((p,i) => <g key={p.i} className="dashboard-trend-point" style={{animationDelay: `${180+i*85}ms`}}>
          <title>{p.score} из 100</title>
          <circle cx={p.x} cy={p.y} r="4.5" fill="var(--acc)" stroke="var(--card)" strokeWidth="2"/>
          <text x={p.x} y={p.y-10} textAnchor="middle" fill="var(--ink2)" fontSize="12">{p.score}</text>
        </g>)}
        <text x={left} y={height-5} fill="var(--ink3)" fontSize="12">Начало периода</text>
        <text x={width-right} y={height-5} textAnchor="end" fill="var(--ink3)" fontSize="12">эта неделя</text>
      </svg>}
    </div>
  </section>;
}

export function mountWeeklyChart(el,weeks) {
  const root = createRoot(el);
  root.render(<WeeklyChart weeks={Array.isArray(weeks) ? weeks : []}/>);
  return () => root.unmount();
}
