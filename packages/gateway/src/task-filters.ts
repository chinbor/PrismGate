export const modalityAliases = {
  chat: ['chat', 'text', 'completion', 'chat.completion', 'embed', 'embedding'],
  image: ['image', 'images', 'img', 'vision', 'generate'],
  video: ['video', 'videos', 'vid'],
  audio: ['audio', 'audios', 'speech', 'tts', 'music', 'transcribe', 'transcription', 'lyric'],
};
export const statusAliases = {
  active: ['queued', 'running', 'processing', 'pending', 'in_progress'],
  done: ['succeeded', 'completed', 'success', 'done'],
  failed: ['failed', 'error', 'err', 'timeout'],
};
export function classify<T extends string>(aliases: Record<T, string[]>, value: string) {
  return (Object.keys(aliases) as T[]).find((key) => aliases[key].includes(value));
}
