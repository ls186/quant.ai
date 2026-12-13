/**
 * quant.ai - AI 加密货币自动交易系统
 * Copyright (C) 2025 sixi
 * 
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 * 
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
 * GNU Affero General Public License for more details.
 * 
 * You should have received a copy of the GNU Affero General Public License
 * along with this program. If not, see <https://www.gnu.org/licenses/>.
 */

import { defineConfig } from "tsdown";
import { createBuildIdentity } from "./scripts/build-identity.mjs";
import { fileURLToPath } from "node:url";
import { writeFileSync } from "node:fs";

const identity = createBuildIdentity(fileURLToPath(new URL('.', import.meta.url)));

export default defineConfig({
  define: {
    __QUANT_BUILD_IDENTITY__: JSON.stringify(identity),
  },
  onSuccess: () => {
    writeFileSync(new URL('./dist/build-identity.json',import.meta.url),JSON.stringify({...identity,mode:'bundled'},null,2)+'\n');
  },
  entry: ["./src/index.ts"],
  sourcemap: false,
  outDir: "dist",
  outputOptions: {
    // 中文注释：服务端冷部署必须先执行数据库预检，内联 chunk 可避免业务模块在预检前初始化数据库 client。
    inlineDynamicImports: true,
  },
});
