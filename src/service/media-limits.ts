export const uploadLimitMb = 30;
export const uploadLimitBytes = uploadLimitMb * 1024 ** 2;
export const photoLimitMegapixels = 64;
export const photoUploadHint = `JPEG ou PNG até ${ uploadLimitMb } MB e ${ photoLimitMegapixels } megapíxeis.`;

export const telegramDownloadLimitMb = 20;
export const telegramDownloadLimitBytes = telegramDownloadLimitMb * 1024 ** 2;

export const videoAudioLimitMinutes = 20;
export const videoAudioLimitSeconds = videoAudioLimitMinutes * 60;
export const videoAudioTooLong = `O áudio tem de ter menos de ${ videoAudioLimitMinutes } minutos para criar um vídeo.`;

export const emptyFile = 'O ficheiro está vazio. Escolhe outro ficheiro.';
export const uploadTooLarge = `O ficheiro excede ${ uploadLimitMb } MB. Envia um ficheiro mais pequeno.`;
