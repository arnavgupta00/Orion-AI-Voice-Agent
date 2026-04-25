/**
 * Tiny utility for parsing SDP. We only need the `mid` values of the
 * audio sections (in order) so we can hand them to the Cloudflare SFU
 * `tracks/new` call alongside an offer.
 */
export function parseAudioMids(sdp: string): string[] {
  const lines = sdp.split(/\r?\n/);
  const mids: string[] = [];
  let inAudio = false;
  for (const line of lines) {
    if (line.startsWith("m=")) {
      inAudio = line.startsWith("m=audio");
    } else if (inAudio && line.startsWith("a=mid:")) {
      mids.push(line.slice(6).trim());
    }
  }
  return mids;
}
