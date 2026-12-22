/**
 * Moved to supabase/functions/_shared/error-reporter.ts so every Edge
 * Function can reach function_errors. Re-exported here so the admin
 * dispatcher and its handlers keep their import path and behaviour.
 */
export { reportFunctionError } from '../../_shared/error-reporter.ts';
