import type { PaginationMeta } from '../api/types';
import { CustomButton } from '../ui';

export interface PaginationBarProps {
  pagination: PaginationMeta | null | undefined;
  itemLabel: string;
  onPageChange: (nextPage: number) => void;
}

export function PaginationBar({ pagination, itemLabel, onPageChange }: PaginationBarProps) {
  if (!pagination || pagination.totalPages <= 1) return null;

  return (
    <div
      className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-[12.5px]"
      style={{ borderTop: '1px solid var(--border-hairline)', color: 'var(--text-secondary)' }}
    >
      <span className="font-mono tabular-nums">
        Page {pagination.page} of {pagination.totalPages} ({pagination.total} {itemLabel})
      </span>
      <div className="flex items-center gap-1">
        <CustomButton
          variant="outline"
          visualSize="xs"
          disabled={pagination.page <= 1}
          onClick={() => onPageChange(Math.max(1, pagination.page - 1))}
        >
          Previous
        </CustomButton>
        <CustomButton
          variant="outline"
          visualSize="xs"
          disabled={pagination.page >= pagination.totalPages}
          onClick={() => onPageChange(Math.min(pagination.totalPages, pagination.page + 1))}
        >
          Next
        </CustomButton>
      </div>
    </div>
  );
}
