import type { ReactNode } from 'react';
import type { PaginationMeta } from '../api/types';
import { cn } from '../ui';
import { PaginationBar } from './PaginationBar';

export interface AdminTableColumn {
  key: string;
  label: string;
  tooltip?: ReactNode;
  className?: string;
}

export interface AdminTableProps {
  minWidthClass?: string;
  columns: ReadonlyArray<AdminTableColumn>;
  isEmpty: boolean;
  emptyMessage: string;
  pagination?: PaginationMeta | null;
  itemLabel?: string;
  onPageChange?: (nextPage: number) => void;
  /** Responsive stacked mobile card list shown below `md` (< 768px). */
  mobileCards?: ReactNode;
  children: ReactNode;
}

export function AdminTable({
  minWidthClass = 'min-w-[880px]',
  columns,
  isEmpty,
  emptyMessage,
  pagination,
  itemLabel = 'items',
  onPageChange,
  mobileCards,
  children,
}: AdminTableProps) {
  return (
    <div
      className="overflow-hidden rounded-[10px]"
      style={{ backgroundColor: 'var(--bg-card)', border: '1px solid var(--border-hairline)' }}
    >
      <div className={cn('kl-scroll-subtle overflow-x-auto', Boolean(mobileCards) && 'hidden md:block')}>
        <table className={cn('w-full border-collapse text-left text-[13px]', minWidthClass)}>
          <thead>
            <tr
              style={{
                backgroundColor: 'var(--bg-sidebar)',
                borderBottom: '1px solid var(--border-hairline)',
                color: 'var(--text-secondary)',
              }}
            >
              {columns.map((col, idx) => (
                <th
                  key={col.key}
                  className={cn(
                    'py-3 font-medium whitespace-nowrap',
                    idx === 0 || idx === columns.length - 1 ? 'px-4' : 'px-3',
                    col.className,
                  )}
                >
                  {col.tooltip ? (
                    <span
                      className={cn(
                        'inline-flex items-center gap-1.5',
                        col.className?.includes('text-right') && 'justify-end',
                      )}
                    >
                      <span>{col.label}</span>
                      {col.tooltip}
                    </span>
                  ) : (
                    col.label
                  )}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {isEmpty ? (
              <tr>
                <td
                  colSpan={columns.length}
                  className="px-4 py-10 text-center"
                  style={{ color: 'var(--text-muted)' }}
                >
                  {emptyMessage}
                </td>
              </tr>
            ) : (
              children
            )}
          </tbody>
        </table>
      </div>

      {mobileCards ? (
        <div className="md:hidden">
          {isEmpty ? (
            <div className="px-4 py-10 text-center text-[13px]" style={{ color: 'var(--text-muted)' }}>
              {emptyMessage}
            </div>
          ) : (
            <div className="flex flex-col divide-y divide-[var(--border-hairline)]">
              {mobileCards}
            </div>
          )}
        </div>
      ) : null}

      {pagination && onPageChange ? (
        <PaginationBar
          pagination={pagination}
          itemLabel={itemLabel}
          onPageChange={onPageChange}
        />
      ) : null}
    </div>
  );
}
