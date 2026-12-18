import { ChevronLeft, ChevronRight } from "lucide-react";
import { formatInteger } from "../data/formatters";

export interface PagerProps {
	/** 1-based page. */
	page: number;
	pageSize: number;
	total: number;
	onPage: (page: number) => void;
	/** Plural noun for the range label ("sessions"). */
	noun: string;
	disabled?: boolean;
}

/** "51–100 of 8,929 sessions" with previous/next controls for server-paginated lists. */
export function Pager({ page, pageSize, total, onPage, noun, disabled }: PagerProps) {
	const pages = Math.max(1, Math.ceil(total / pageSize));
	const first = total === 0 ? 0 : (page - 1) * pageSize + 1;
	const last = Math.min(total, page * pageSize);
	return (
		<div className="pager">
			<span className="micro">
				{total === 0
					? `No ${noun}`
					: `${formatInteger(first)}–${formatInteger(last)} of ${formatInteger(total)} ${noun}`}
			</span>
			<div className="row" style={{ gap: 4 }}>
				<button
					type="button"
					className="btn"
					data-size="sm"
					data-variant="ghost"
					disabled={disabled || page <= 1}
					onClick={() => onPage(page - 1)}
					aria-label="Previous page"
				>
					<ChevronLeft size={13} /> Prev
				</button>
				<span className="micro num">
					{formatInteger(Math.min(page, pages))} / {formatInteger(pages)}
				</span>
				<button
					type="button"
					className="btn"
					data-size="sm"
					data-variant="ghost"
					disabled={disabled || page >= pages}
					onClick={() => onPage(page + 1)}
					aria-label="Next page"
				>
					Next <ChevronRight size={13} />
				</button>
			</div>
		</div>
	);
}
