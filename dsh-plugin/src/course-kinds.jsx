// The launcher uses the host's theme. When mounted inside the classroom,
// the library and the sidebar use the classroom's own light/dark palette.
const sheet=`
  .lh-course-kinds {
    --kind-line:var(--dsw-alias-border-l3, GrayText);
    --kind-muted:var(--dsw-alias-label-secondary, CanvasText);
    --kind-ink:var(--dsw-alias-label-primary, CanvasText);
    --kind-hover:var(--dsw-alias-interactive-bg-hover, ButtonFace);
    --kind-active:var(--dsw-alias-interactive-bg-active, ButtonFace);
    display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:2px;
    box-sizing:border-box;padding:2px;border:1px solid var(--kind-line);border-radius:8px;
  }
  .study aside .lh-course-kinds {
    --kind-line:var(--ds-line);--kind-muted:var(--ds-muted);--kind-ink:var(--ds-ink);
    --kind-hover:var(--ds-hover);--kind-active:var(--ds-chosen);
    flex:none;margin:0 12px 8px;
  }
  .lh-course-kinds button {
    min-width:0;min-height:28px;padding:3px 8px;border:0;border-radius:6px;
    font:inherit;font-size:13px;cursor:pointer;text-align:center;
    background:transparent;color:var(--kind-muted)
  }
  .lh-course-kinds button:not(:disabled):hover {background:var(--kind-hover);color:var(--kind-ink)}
  .lh-course-kinds button[aria-pressed=true] {background:var(--kind-active);color:var(--kind-ink);font-weight:600}
  .lh-course-kinds button:focus-visible {outline:2px solid var(--kind-ink);outline-offset:-2px}
  @media (pointer:coarse) { .lh-course-kinds button {min-height:40px} }
`

export function CourseKinds({value,onChange,disabled=false}) {
  return <div className="lh-course-kinds" role="group" aria-label="课程类型">
    <style>{sheet}</style>
    {Object.entries({teach:'教学',practice:'练习',all:'全部'}).map(([kind,label])=>
      <button key={kind} type="button" disabled={disabled} aria-pressed={kind===value}
        onClick={()=>onChange(kind)}>{label}</button>)}
  </div>
}
