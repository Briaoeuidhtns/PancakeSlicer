import { computeFins, optionsFromDialog } from 'support-fins/plugins/shared/engine/fins_entry.js';
import { reportLine } from 'support-fins/plugins/shared/engine/report.js';
import { readSTL, writeBinarySTL } from 'support-fins/web/stl.js';

export async function runSupportFins(input, filename, nozzle, layerHeight) {
  const options = optionsFromDialog({ nozzle, layerHeight });
  const { triangles, offset, stats } = computeFins(readSTL(input), { ...options, diagnostics: true });
  const report = reportLine(stats);
  if (!triangles.length) return { stats, report: `${report}; no fins, nothing written` };

  const vertices = new Array(triangles.length / 3);
  for (let i = 0; i < triangles.length; i += 3)
    vertices[i / 3] = [triangles[i] - offset.x, triangles[i + 1] - offset.y, triangles[i + 2] - offset.z];
  const name = filename.split('/').pop().replace(/\.stl$/i, '');
  const stl = new Uint8Array(await writeBinarySTL(vertices, `${name} fins`).arrayBuffer());
  return { stl, stats, report };
}
