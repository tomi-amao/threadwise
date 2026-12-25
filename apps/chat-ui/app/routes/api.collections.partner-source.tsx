/**
 * The message or file behind a partner's sales report. The report is read as the signed-in user
 * before a short-lived link is signed, so another business's report answers 404.
 */

import { redirect, type LoaderFunctionArgs } from 'react-router';
import { partnerSourceUrl } from '~/lib/api/partner-sales.server';
import { getRequestSupabaseClient, requireUser } from '~/lib/supabase-server';

export async function loader({ request }: LoaderFunctionArgs) {
  await requireUser(request);
  const reportId = new URL(request.url).searchParams.get('report') ?? '';
  const url = await partnerSourceUrl(getRequestSupabaseClient(request), reportId);
  if (!url) throw new Response('That file was not found.', { status: 404 });
  return redirect(url);
}
