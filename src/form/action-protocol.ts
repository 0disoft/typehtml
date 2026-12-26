export const v2Media = 'application/vnd.typehtml.submission-v3+json';
export const v3Media = 'application/vnd.typehtml.submission-v4+json';
export const v3Result = 'typehtml-submission-result/4';

export const v2Protocol = {
  transport: 'typehtml-transport/2',
  route: '/_th/',
  media: v2Media,
  result: 'typehtml-submission-result/3',
} as const;

export const v3Protocol = {
  transport: 'typehtml-transport/3',
  route: '/_th/v3/',
  media: v3Media,
  result: v3Result,
} as const;

export function protocolFor(source: object) {
  return 'protocol' in source && source.protocol === v3Protocol.transport ? v3Protocol : v2Protocol;
}

export function actionSuffix(protocol: typeof v2Protocol | typeof v3Protocol, id: string, digest: string) {
  return protocol.route + id + '/' + digest;
}
