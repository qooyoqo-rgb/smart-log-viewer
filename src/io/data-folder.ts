export const recordName = /^record_(\d{8}_\d{6})(?:_(\d+))?(?:_to_now)?\.log$/i;

export function classifyDataFiles(files: readonly File[]): { sensors: File[]; app: File | null; maps: File[]; cpu: File[] } {
  const apps = files.filter(file => /^app\.log$/i.test(file.name));
  if (apps.length > 1) throw new Error('目录中有多份 app.log，请选择一份 data 文件夹。');
  return {
    sensors: files.filter(file => recordName.test(file.name) || /^(?:record\.log|segment_\d+\.(?:log|sensorlog))$|\.sensorlog$/i.test(file.name)),
    app: apps[0] ?? null,
    maps: files.filter(file => /\.(?:ya?ml|pgm|png|pbstream)$/i.test(file.name)),
    cpu: files.filter(file => /^cpu(?:_.*)?\.csv$/i.test(file.name) || /(?:^|\/)cpu\/[^/]+\.csv$/i.test(file.webkitRelativePath)),
  };
}
