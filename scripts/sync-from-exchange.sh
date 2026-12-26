#!/bin/bash

# quant.ai - AI 加密货币自动交易系统
# Copyright (C) 2025 sixi
# 
# This program is free software: you can redistribute it and/or modify
# it under the terms of the GNU Affero General Public License as published by
# the Free Software Foundation, either version 3 of the License, or
# (at your option) any later version.
# 
# This program is distributed in the hope that it will be useful,
# but WITHOUT ANY WARRANTY; without even the implied warranty of
# MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
# GNU Affero General Public License for more details.
# 
# You should have received a copy of the GNU Affero General Public License
# along with this program. If not, see <https://www.gnu.org/licenses/>.

# =====================================================
# 从交易所同步账户并保留历史
# 支持 Gate.io、Binance 和 OKX 交易所
# =====================================================

set -e

echo "=================================================="
echo "  从交易所同步账户资金"
echo "=================================================="
echo ""

# 颜色定义
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
NC='\033[0m'

# 检查 .env 文件
if [ ! -f .env ]; then
    echo -e "${RED}❌ 错误: .env 文件不存在${NC}"
    exit 1
fi

echo -e "${GREEN}✅ 找到 .env 文件${NC}"

# 读取环境变量
source .env

# 获取配置的交易所
EXCHANGE=${EXCHANGE:-gate}
EXCHANGE=$(echo "$EXCHANGE" | tr '[:upper:]' '[:lower:]')

echo "交易所: $EXCHANGE"
echo ""

# 显示警告
echo -e "${YELLOW}⚠️  警告:${NC}"
echo "   此操作将："
echo "   1. 获取已绑定账户余额和持仓"
echo "   2. 追加账户快照，保留原有历史、基准及熔断"
echo "   3. 对账当前持仓"
echo ""

# 询问确认
read -p "确定要继续吗？[y/N] " -n 1 -r
echo ""
if [[ ! $REPLY =~ ^[Yy]$ ]]; then
    echo -e "${YELLOW}⚠️  操作已取消${NC}"
    exit 0
fi

echo ""
echo "=================================================="
echo "  开始同步..."
echo "=================================================="
echo ""

# 执行同步脚本
node --env-file=.env --import tsx ./src/database/sync-from-exchange.ts

echo ""
echo "=================================================="
echo -e "${GREEN}✅ 同步完成！${NC}"
echo "=================================================="
echo ""

