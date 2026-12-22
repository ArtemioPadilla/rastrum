import type { SupabaseClient } from '@supabase/supabase-js';

export interface PoolAnalytics {
  poolId: string;
  totalCap: number;
  used: number;
  pctUsed: number;
  uniqueUsers: number;
  topTaxa: Array<{
    scientific_name: string;
    common_name: string | null;
    kingdom: string;
    count: number;
  }>;
  dailyUsage: Array<{
    date: string;
    calls: number;
  }>;
}

/** Shape returned by the pool_top_taxa RPC. The RPC column is
 *  `call_count` — keep both fields here so the dashboard renders
 *  whichever the server emits (the stub currently returns nothing,
 *  so no rows hit either path; future implementation will pick one). */
interface RpcTaxaRow {
  scientific_name: string;
  common_name?: string | null;
  kingdom?: string;
  count?: number;
  call_count?: number;
}

/** Shape returned by the pool_daily_usage RPC. The RPC column is
 *  `usage_date`; pre-2026-05-07 the client expected `date` and the
 *  chart silently rendered with `undefined` x-axis values. */
interface RpcDailyRow {
  usage_date: string;
  calls: number;
}


/**
 * Fetch analytics for a single sponsor pool.
 *
 * Accepts a Supabase client so the caller controls auth context and the
 * function stays testable (no singleton import). Null when there is no such
 * pool; a read that fails throws, so the dashboard can say so instead of
 * showing zeros.
 */
export async function fetchPoolAnalytics(
  supabase: SupabaseClient,
  poolId: string,
): Promise<PoolAnalytics | null> {
  // Pool metadata
  const { data: pool, error: poolError } = await supabase
    .from('sponsor_pools')
    .select('id, total_cap, used')
    .eq('id', poolId)
    .maybeSingle();
  if (poolError) throw poolError;
  if (!pool) return null;

  const typedPool = pool as { id: string; total_cap: number; used: number };

  // Top taxa detected via this pool
  const { data: taxa, error: taxaError } = await supabase.rpc('pool_top_taxa', { p_pool_id: poolId });
  if (taxaError) throw taxaError;

  // Daily usage histogram
  const { data: daily, error: dailyError } = await supabase.rpc('pool_daily_usage', { p_pool_id: poolId });
  if (dailyError) throw dailyError;

  // Unique beneficiaries since the pool began: pool_beneficiaries returns
  // one row per user, and only to the pool's sponsor.
  const { data: usersData, error: usersError } = await supabase.rpc('pool_beneficiaries', {
    p_pool_id: poolId, p_since: '2000-01-01',
  });
  if (usersError) throw usersError;
  const uniqueUsers = (usersData as unknown[] | null)?.length ?? 0;

  const topTaxa: PoolAnalytics['topTaxa'] = ((taxa as RpcTaxaRow[] | null) ?? [])
    .slice(0, 10)
    .map((row) => ({
      scientific_name: row.scientific_name,
      common_name: row.common_name ?? null,
      kingdom: row.kingdom ?? '',
      count: row.count ?? row.call_count ?? 0,
    }));

  const dailyUsage: PoolAnalytics['dailyUsage'] = ((daily as RpcDailyRow[] | null) ?? [])
    .map((row) => ({ date: row.usage_date, calls: row.calls }));

  return {
    poolId: typedPool.id,
    totalCap: typedPool.total_cap,
    used: typedPool.used,
    pctUsed: typedPool.total_cap > 0
      ? (typedPool.used / typedPool.total_cap) * 100
      : 0,
    uniqueUsers,
    topTaxa,
    dailyUsage,
  };
}

/**
 * Pure helper: aggregate raw usage rows into daily buckets.
 * Exported for unit testing.
 */
export function aggregateDailyUsage(
  rows: ReadonlyArray<{ created_at: string }>,
): Array<{ date: string; calls: number }> {
  const dailyMap = new Map<string, number>();
  for (const row of rows) {
    const date = row.created_at.slice(0, 10);
    dailyMap.set(date, (dailyMap.get(date) ?? 0) + 1);
  }
  return Array.from(dailyMap.entries())
    .map(([date, calls]) => ({ date, calls }))
    .sort((a, b) => a.date.localeCompare(b.date));
}

/**
 * Pure helper: count unique values in a field.
 * Exported for unit testing.
 */
export function countUniqueUsers(
  rows: ReadonlyArray<{ beneficiary_id: string }>,
): number {
  return new Set(rows.map((r) => r.beneficiary_id)).size;
}
