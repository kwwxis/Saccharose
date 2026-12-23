import { fileURLToPath, pathToFileURL } from 'url';
import fs from "fs";
import path from "path";
import sharp from "sharp";
import os from "os";
import { Worker, isMainThread, parentPort } from "worker_threads";
import { fsWalkSync } from '../../util/fsutil.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const combinedDir = "E:/GameDataAssets/GenshinAssets/Texture2D/";
const sourceDir = "C:/HoyoTools/AnimeStudio/GI_OutputFiles";
const targetDir = "E:/GameDataAssets/GenshinAssets/Texture2D_Archive/Texture2D_7.3";
const NUM_WORKERS = Math.max(1, os.cpus().length - 1);

sharp.cache(false);

async function runMain() {
  const existingTargetNames = new Set<string>();
  for (let file of fsWalkSync(targetDir)) {
    existingTargetNames.add(path.basename(file));
  }
  console.log(`Found ${existingTargetNames.size} existing files in target dir.`);

  const allFiles: string[] = [];
  for (let file of fsWalkSync(sourceDir)) {
    allFiles.push(file.replace(/\\/g, "/"));
  }

  const files = allFiles.filter((file) => !existingTargetNames.has(path.basename(file)));
  const skipped = allFiles.length - files.length;

  const total = files.length;
  let numCopied = 0;
  let completed = 0;
  console.log(`Found ${allFiles.length} source files, skipping ${skipped} already in target dir. Processing ${total}. Using ${NUM_WORKERS} workers.`);

  const queue = [...files];

  function dispatchTask(worker: Worker) {
    const task = queue.pop();
    if (task) {
      worker.postMessage({ file: task });
    } else {
      worker.postMessage({ exit: true });
    }
  }

  const workers: Worker[] = [];
  for (let i = 0; i < NUM_WORKERS; i++) {
    const worker = new Worker(__filename, {
      workerData: null,
      execArgv: process.execArgv, // inherit same TS/JS flags
    });

    worker.on("message", (msg: { done?: string; error?: string, didCopy?: boolean }) => {
      if (msg.done) {
        completed++;
        if (msg.didCopy) {
          numCopied++;
        }
        if (completed % 100 === 0 || completed === total) {
          const pct = ((completed / total) * 100).toFixed(2);
          console.log(`${completed} / ${total} (${pct}%) - Copied: ${numCopied}`);
        }
        dispatchTask(worker);
      } else if (msg.error) {
        console.error("Worker error:", msg.error);
        dispatchTask(worker);
      }
    });

    worker.on("error", (err) => {
      console.error("Worker crashed:", err);
    });

    workers.push(worker);
  }

  // Start working
  for (const worker of workers) {
    dispatchTask(worker);
  }
}

/**
 * Helper to get true visual dimensions accounting for EXIF rotation.
 */
function getOrientedDimensions(meta) {
  const isRotated = meta.orientation >= 5 && meta.orientation <= 8;
  return {
    width: isRotated ? meta.height : meta.width,
    height: isRotated ? meta.width : meta.height,
  };
}

/**
 * Compares two image buffers for identical dimensions and visual similarity.
 * @param {Buffer} buf1 - First image buffer
 * @param {Buffer} buf2 - Second image buffer
 * @param {number} threshold - Max allowed pixel difference (0.0 to 1.0)
 */
async function areImagesSameDimensionsAndSimilar(buf1, buf2, threshold = 0.01) {
  // 1. Fast path: Exact byte-for-byte match
  if (buf1.equals(buf2)) {
    return { isSame: true, difference: 0, reason: 'exact_match' };
  }

  // 2. Header-only check: Verify dimensions match before decoding pixels
  const [meta1, meta2] = await Promise.all([
    sharp(buf1).metadata(),
    sharp(buf2).metadata(),
  ]);

  const dim1 = getOrientedDimensions(meta1);
  const dim2 = getOrientedDimensions(meta2);

  if (dim1.width !== dim2.width || dim1.height !== dim2.height) {
    return {
      isSame: false,
      difference: 1,
      reason: `dimension_mismatch (${dim1.width}x${dim1.height} vs ${dim2.width}x${dim2.height})`,
    };
  }

  // 3. Normalize both images to a small 64x64 grayscale raw pixel buffer
  const size = 64;
  const normalize = (buffer) =>
    sharp(buffer)
      .rotate() // Auto-orients based on EXIF metadata
      .resize(size, size, { fit: 'fill' })
      .grayscale()
      .raw()
      .toBuffer();

  const [raw1, raw2] = await Promise.all([normalize(buf1), normalize(buf2)]);

  // 4. Calculate Mean Absolute Error (MAE)
  let totalDiff = 0;
  for (let i = 0; i < raw1.length; i++) {
    totalDiff += Math.abs(raw1[i] - raw2[i]);
  }

  const avgDiff = totalDiff / (raw1.length * 255);

  return {
    isSame: avgDiff <= threshold,
    difference: Number(avgDiff.toFixed(5)),
    reason: avgDiff <= threshold ? 'visual_match' : 'visual_mismatch',
  };
}

async function runWorker() {
  if (!parentPort) return;

  parentPort.on("message", async (msg: { file?: string; exit?: boolean }) => {
    if (msg.exit) {
      process.exit(0);
    }

    if (msg.file) {
      try {
        const file = msg.file;
        const basename = path.basename(file);

        const existingName = combinedDir + basename;
        const targetName = targetDir + '/' + basename;

        let shouldCopy = false;

        if (!fs.existsSync(existingName)) {
          shouldCopy = true;
        } else {
          const buff1 = await sharp(file).toBuffer();
          const buff2 = await sharp(existingName).toBuffer();
          const { isSame, difference, reason } = await areImagesSameDimensionsAndSimilar(buff1, buff2);
          if (!isSame) {
            shouldCopy = true;
          }
      }

        if (shouldCopy) {
          fs.copyFileSync(file, targetName);
        }

        parentPort?.postMessage({ done: file, didCopy: shouldCopy });
      } catch (err: any) {
        parentPort?.postMessage({ error: err.message });
      }
    }
  });
}

if (isMainThread) {
  if (import.meta.url === pathToFileURL(process.argv[1]).href) {
    await runMain();
  }
} else {
  await runWorker();
}
