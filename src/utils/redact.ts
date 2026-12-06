const PROVIDER_KEY_VARS = ['OPENROUTER_API_KEY', 'OPENROUTER_DICE_ORACLE_API_KEY', 'ANTHROPIC_API_KEY'];
// Shorter values are placeholders, not keys; replacing them would mangle ordinary words.
const MIN_KEY_LENGTH = 8;

/**
 * Removes provider API keys from log lines and from text saved in failures.json, which the GUI
 * shows and runs share.
 */
export function redactProviderKeys(text: string): string {
  return PROVIDER_KEY_VARS.reduce((result, name) => {
    const key = process.env[name];
    return key && key.length >= MIN_KEY_LENGTH ? result.replaceAll(key, '[redacted]') : result;
  }, text);
}
