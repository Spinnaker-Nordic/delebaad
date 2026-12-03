const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789'
// Bytes at or above this limit are rejected so every character is equally likely.
const UNBIASED_LIMIT = 256 - (256 % ALPHABET.length)

export function generateTemporaryPassword(length = 20) {
  let password = ''
  const bytes = new Uint8Array(length * 2)
  while (password.length < length) {
    crypto.getRandomValues(bytes)
    for (const byte of bytes) {
      if (byte < UNBIASED_LIMIT) {
        password += ALPHABET[byte % ALPHABET.length]
        if (password.length === length) break
      }
    }
  }
  return password
}
