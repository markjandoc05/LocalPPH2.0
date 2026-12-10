import { extractAdSensePublisherId } from '@/lib/integrations/adsense';
import { getSettings } from '@/lib/settings/settings-service';

/**
 * Server-render AdSense's site-ownership meta tag so Google's crawler can
 * verify the site from the initial HTML.
 *
 * The ad script itself is not loaded here: SiteIntegrations loads it in the
 * browser only after the visitor accepts cookies (or when the consent banner
 * is turned off). The raw admin snippet stays private; only the validated
 * publisher ID is exposed.
 */
export default async function AdSenseAccountMeta() {
  const settings = await getSettings();
  const publisherId = extractAdSensePublisherId(settings.googleAdSense.codeSnippet);

  if (!settings.googleAdSense.enabled || !publisherId) return null;

  return <meta name="google-adsense-account" content={publisherId} />;
}
