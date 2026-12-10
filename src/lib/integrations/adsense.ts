const ADSENSE_SCRIPT_MARKER = 'pagead2.googlesyndication.com/pagead/js/adsbygoogle.js';
const ADSENSE_PUBLISHER_ID_PATTERN = /\bca-pub-\d{6,32}\b/i;

export const ADSENSE_SNIPPET_MAX_LENGTH = 4000;

/** Extract a publisher ID only from Google's official AdSense loader snippet. */
export const extractAdSensePublisherId = (snippet: unknown): string => {
  if (typeof snippet !== 'string') return '';

  const normalizedSnippet = snippet.trim();
  if (
    !normalizedSnippet ||
    normalizedSnippet.length > ADSENSE_SNIPPET_MAX_LENGTH ||
    !normalizedSnippet.toLowerCase().includes(ADSENSE_SCRIPT_MARKER) ||
    !/<script\b/i.test(normalizedSnippet)
  ) {
    return '';
  }

  return normalizedSnippet.match(ADSENSE_PUBLISHER_ID_PATTERN)?.[0].toLowerCase() || '';
};

export const isValidAdSenseSnippet = (snippet: unknown): boolean => Boolean(extractAdSensePublisherId(snippet));

// Google's published certification authority ID for AdSense in ads.txt records.
const GOOGLE_ADS_TXT_CERTIFICATION_ID = 'f08c47fec0942fa0';

/**
 * Build the ads.txt record that authorizes Google to sell this site's ad
 * inventory for the configured publisher. Returns '' when no valid AdSense
 * snippet is configured.
 */
export const buildAdsTxt = (snippet: unknown): string => {
  const publisherId = extractAdSensePublisherId(snippet);
  if (!publisherId) return '';

  // ads.txt uses the bare "pub-" ID, without the "ca-" prefix of the ad client.
  const sellerAccountId = publisherId.replace(/^ca-/, '');
  return `google.com, ${sellerAccountId}, DIRECT, ${GOOGLE_ADS_TXT_CERTIFICATION_ID}\n`;
};
