export default function Loading() {
	return (
		<div aria-busy="true" className="flex h-dvh min-w-0 flex-col overflow-hidden bg-background">
			<div aria-hidden="true" className="flex h-15 shrink-0 items-center border-b border-border px-5">
				<div className="h-5 w-52 max-w-[60%] rounded-md bg-muted" />
			</div>
			<div aria-hidden="true" className="mx-auto flex min-h-0 w-full max-w-3xl flex-1 flex-col justify-end gap-8 px-4 pb-5">
				<div className="space-y-3 motion-safe:animate-pulse">
					<div className="h-3 w-4/5 rounded bg-muted" />
					<div className="h-3 w-full rounded bg-muted" />
					<div className="h-3 w-3/5 rounded bg-muted" />
				</div>
				<div className="h-16 shrink-0 rounded-2xl border border-border bg-card" />
			</div>
		</div>
	);
}
