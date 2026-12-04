import { MAX_PLANTS, ReadError } from './read-params';

const gisHost = process.env.QGIS_SERVER_HOST || 'https://gis.biip.lt';
const MAX_GIS_BYTES = 2 * 1_024 * 1_024;
const GIS_TIMEOUT_MS = 3_000;

interface GisFields {
  name?: string;
  power?: string | number | null;
  geom?: object | null;
}

async function gisBody(response: Response): Promise<unknown> {
  if (!response.ok || !response.body) {
    throw new ReadError('GIS service unavailable', 502);
  }
  if (Number(response.headers.get('content-length')) > MAX_GIS_BYTES) {
    throw new ReadError('GIS response exceeds the size limit', 502);
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_GIS_BYTES) {
        throw new ReadError('GIS response exceeds the size limit', 502);
      }
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks, bytes).toString('utf8'));
  } finally {
    reader.releaseLock();
  }
}

export async function fetchGis(ids: string[], withGeometry = true) {
  const fields = new Map<string, { info: GisFields; bytes: number }>();
  const uniqueIds = [...new Set(ids.filter(Boolean))];
  if (uniqueIds.length) {
    const quoted = uniqueIds.map((id) => `'${id.replace(/'/g, "''")}'`);
    const params = new URLSearchParams({
      SERVICE: 'WFS',
      REQUEST: 'GetFeature',
      TYPENAME: 'hidroelektrines',
      OUTPUTFORMAT: 'application/json',
      WITH_GEOMETRY: withGeometry ? 'yes' : 'no',
      MAXFEATURES: String(MAX_PLANTS + 1),
      EXP_FILTER: `"kadastro_id" IN (${quoted.join(',')})`,
    });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), GIS_TIMEOUT_MS);
    try {
      const response = await fetch(
        `${gisHost}/qgisserver/uetk_public?${params}`,
        {
          signal: controller.signal,
          redirect: 'error',
        }
      );
      const data = (await gisBody(response)) as { features?: unknown } | null;
      const features = data?.features ?? [];
      if (!Array.isArray(features) || features.length > MAX_PLANTS) {
        throw new ReadError('Invalid GIS feature collection', 502);
      }
      const requestedIds = new Set(uniqueIds);
      for (const feature of features) {
        const properties = feature?.properties;
        if (properties?.kadastro_id == null) continue;
        const id = String(properties.kadastro_id);
        if (!requestedIds.has(id) || fields.has(id)) continue;

        const info: GisFields = {};
        if (
          typeof properties.pavadinimas === 'string' &&
          properties.pavadinimas
        ) {
          info.name = properties.pavadinimas;
        }
        if (withGeometry) {
          const power = properties.he_galia;
          if (
            typeof power === 'string' ||
            typeof power === 'number' ||
            power === null
          ) {
            info.power = power;
          }
          if (typeof feature.geometry === 'object')
            info.geom = feature.geometry;
        }
        fields.set(id, {
          info,
          bytes: Buffer.byteLength(JSON.stringify(info)),
        });
      }
    } catch (error) {
      if (controller.signal.aborted)
        throw new ReadError('GIS request timed out', 504);
      if (error instanceof ReadError) throw error;
      throw new ReadError('GIS service unavailable', 502);
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }

  // Multiple stored rows can share a GIS feature. Bound their combined size in the response.
  let bytes = 0;
  return (id: string): GisFields => {
    const entry = fields.get(id);
    if (!entry) return {};
    bytes += entry.bytes;
    if (bytes > MAX_GIS_BYTES) {
      throw new ReadError('GIS fields exceed the response size limit', 502);
    }
    return entry.info;
  };
}
