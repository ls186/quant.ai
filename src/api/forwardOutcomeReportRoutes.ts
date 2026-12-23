import { Hono } from 'hono';
import { loadIsolatedReport, loadLatestDay, startReportPrecompute } from '../scanner/utils/reportRunner';

export function createForwardOutcomeReportRoutes(load: (input: { from: string; to: string }) => Promise<unknown> = loadIsolatedReport, latest = loadLatestDay) {
  if (load===loadIsolatedReport) startReportPrecompute();
  const app = new Hono();
  app.get('/', async c => {
    try {
      const preset=c.req.query('preset');
      if (preset!==undefined) {
        if (preset!=='24h' || c.req.query('from')!==undefined || c.req.query('to')!==undefined)
          throw Error('invalid_forward_report_window');
        return c.json({ success:true, report:await latest() });
      }
      const to = c.req.query('to') || new Date().toISOString();
      const from = c.req.query('from') || new Date(Date.now() - 24 * 3600000).toISOString();
      return c.json({ success: true, report: await load({ from, to }) });
    } catch (error) {
      const message = error instanceof Error && ['forward_report_busy','invalid_forward_report_window','forward_report_window_too_large','forward_report_timeout'].includes(error.message) ? error.message : 'forward_report_failed';
      if (message === 'forward_report_busy') c.header('Retry-After', '1');
      return c.json({ success: false, message }, message === 'invalid_forward_report_window' ? 400 : message === 'forward_report_window_too_large' ? 413 : message === 'forward_report_timeout' ? 504 : message === 'forward_report_busy' ? 503 : 500);
    }
  });
  return app;
}
