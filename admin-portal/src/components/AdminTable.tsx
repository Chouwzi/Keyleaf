import type { ReactNode } from 'react';
import type { PaginationMeta } from '../api/types';
import { cn } from '../ui';
import { PaginationBar } from './PaginationBar';

export interface AdminTableColumn {
  key: string;
  label: string;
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
  children,
}: AdminTableProps) {
  return (
    <div
      className="overflow-x-auto rounded-[10px]"
      style={{ backgroundColor: 'var(--bg-card)', border: '1px solid var(--border-hairline)' }}
    >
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
                  'py-3 font-medium',
                  idx === 0 ? 'px-4' : idx === columns.length - 1 ? 'px-4' : 'px-3',
                  col.className,
                )}
              >
                {col.label}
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
