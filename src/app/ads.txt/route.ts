import { buildAdsTxt } from '@/lib/integrations/adsense';
import { getSettings } from '@/lib/settings/settings-service';

// Read the AdSense setting at request time, not at build time.
export const dynamic = 'force-dynamic';

export async function GET() {
  const settings = await getSettings();
  const adsTxt = buildAdsTxt(settings.googleAdSense?.codeSnippet);

  if (!adsTxt) {
    return new Response('Not found\n', {
      status: 404,
      headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
    });
  }

  return new Response(adsTxt, {
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'public, max-age=3600',
    },
  });
}
