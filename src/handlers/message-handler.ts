/**
 * 消息处理器
 *
 * 处理接收到的 QQ 消息事件，包含：
 * - 命令解析与分发
 * - CD 冷却管理
 * - 消息发送工具函数
 *
 * 最佳实践：将不同类型的业务逻辑拆分到不同的 handler 文件中，
 * 保持每个文件职责单一。
 */
import { spawn } from 'node:child_process';
import path from 'node:path';

import type { OB11Message, OB11PostSendMsg } from 'napcat-types/napcat-onebot';
import type { NapCatPluginContext } from 'napcat-types/napcat-onebot/network/plugin/types';
import { pluginState } from '../core/state';

// ==================== 重启计划管理 ====================

/** 重启定时器 */
let rebootTimer: NodeJS.Timeout | null = null;
/** 重启目标群号（用于发送通知） */
let rebootGroupId: string | null = null;
/** 重启倒计时开始时间戳 */
let rebootStartTime: number | null = null;
/** 重启倒计时总长（毫秒） */
const REBOOT_DELAY_MS = 5 * 60 * 1000; // 5分钟（原来是0.5*60*1000，应该是笔误，修正为5分钟）

/**
 * 清除重启计划
 */
function clearRebootPlan() {
    if (rebootTimer) {
        clearTimeout(rebootTimer);
        rebootTimer = null;
    }
    rebootGroupId = null;
    rebootStartTime = null;
}

/**
 * 执行重启操作（使用 spawn 调用 bat 文件）
 */
function executeReboot(ctx: NapCatPluginContext) {
    // 路径写法：统一用正斜杠，或者用双反斜杠 \\，或者用 path.join
    const batPath = 'E:\\qitemodserver_infinite\\autorestart.bat';

    // 使用 spawn 通过 cmd.exe 执行 bat
    const child = spawn('cmd.exe', ['/c', batPath], {
        cwd: path.dirname(batPath),      // 工作目录设为 bat 所在目录
        stdio: 'pipe',                   // 捕获输出（也可用 'ignore' 如果不需要输出）
    });

    let stdout = '';
    let stderr = '';

    child.stdout?.on('data', (data: Buffer) => {
        stdout += data.toString();
    });

    child.stderr?.on('data', (data: Buffer) => {
        stderr += data.toString();
    });

    child.on('error', (err) => {
        pluginState.logger.error('无法启动重启脚本:', err.message);
        if (rebootGroupId) {
            sendGroupMessage(ctx, rebootGroupId, '重启脚本启动失败，请检查日志。').catch(() => {});
        }
        clearRebootPlan();
    });

    child.on('close', (code) => {
        if (code !== 0) {
            pluginState.logger.error(`重启脚本执行失败，退出码: ${code}, stderr: ${stderr}`);
            if (rebootGroupId) {
                sendGroupMessage(ctx, rebootGroupId, '重启脚本执行失败，请检查日志。').catch(() => {});
            }
        } else {
            pluginState.logger.info('重启脚本执行成功');
            if (rebootGroupId) {
                sendGroupMessage(ctx, rebootGroupId, '服务器正在重启...').catch(() => {});
            }
        }
        clearRebootPlan();
    });
}

function formatTime(seconds: number): string {
    const m = Math.floor(seconds / 60);
    const s = seconds % 60;
    return `${m}分${s}秒`;
}


// ==================== CD 冷却管理 ====================

/** CD 冷却记录 key: `${groupId}:${command}`, value: 过期时间戳 */
const cooldownMap = new Map<string, number>();

/**
 * 检查是否在 CD 中
 * @returns 剩余秒数，0 表示可用
 */
function getCooldownRemaining(groupId: number | string, command: string): number {
    const cdSeconds = pluginState.config.cooldownSeconds ?? 60;
    if (cdSeconds <= 0) return 0;

    const key = `${groupId}:${command}`;
    const expireTime = cooldownMap.get(key);
    if (!expireTime) return 0;

    const remaining = Math.ceil((expireTime - Date.now()) / 1000);
    if (remaining <= 0) {
        cooldownMap.delete(key);
        return 0;
    }
    return remaining;
}

/** 设置 CD 冷却 */
function setCooldown(groupId: number | string, command: string): void {
    const cdSeconds = pluginState.config.cooldownSeconds ?? 60;
    if (cdSeconds <= 0) return;
    cooldownMap.set(`${groupId}:${command}`, Date.now() + cdSeconds * 1000);
}

// ==================== 消息发送工具 ====================

/**
 * 发送消息（通用）
 * 根据消息类型自动发送到群或私聊
 *
 * @param ctx 插件上下文
 * @param event 原始消息事件（用于推断回复目标）
 * @param message 消息内容（支持字符串或消息段数组）
 */
export async function sendReply(
    ctx: NapCatPluginContext,
    event: OB11Message,
    message: OB11PostSendMsg['message']
): Promise<boolean> {
    try {
        const params: OB11PostSendMsg = {
            message,
            message_type: event.message_type,
            ...(event.message_type === 'group' && event.group_id
                ? { group_id: String(event.group_id) }
                : {}),
            ...(event.message_type === 'private' && event.user_id
                ? { user_id: String(event.user_id) }
                : {}),
        };
        await ctx.actions.call('send_msg', params, ctx.adapterName, ctx.pluginManager.config);
        return true;
    } catch (error) {
        pluginState.logger.error('发送消息失败:', error);
        return false;
    }
}

/**
 * 发送群消息
 */
export async function sendGroupMessage(
    ctx: NapCatPluginContext,
    groupId: number | string,
    message: OB11PostSendMsg['message']
): Promise<boolean> {
    try {
        const params: OB11PostSendMsg = {
            message,
            message_type: 'group',
            group_id: String(groupId),
        };
        await ctx.actions.call('send_msg', params, ctx.adapterName, ctx.pluginManager.config);
        return true;
    } catch (error) {
        pluginState.logger.error('发送群消息失败:', error);
        return false;
    }
}

/**
 * 发送私聊消息
 */
export async function sendPrivateMessage(
    ctx: NapCatPluginContext,
    userId: number | string,
    message: OB11PostSendMsg['message']
): Promise<boolean> {
    try {
        const params: OB11PostSendMsg = {
            message,
            message_type: 'private',
            user_id: String(userId),
        };
        await ctx.actions.call('send_msg', params, ctx.adapterName, ctx.pluginManager.config);
        return true;
    } catch (error) {
        pluginState.logger.error('发送私聊消息失败:', error);
        return false;
    }
}

// ==================== 合并转发消息 ====================

/** 合并转发消息节点 */
export interface ForwardNode {
    type: 'node';
    data: {
        nickname: string;
        user_id?: string;
        content: Array<{ type: string; data: Record<string, unknown> }>;
    };
}

/**
 * 发送合并转发消息
 * @param ctx 插件上下文
 * @param target 群号或用户 ID
 * @param isGroup 是否为群消息
 * @param nodes 合并转发节点列表
 */
export async function sendForwardMsg(
    ctx: NapCatPluginContext,
    target: number | string,
    isGroup: boolean,
    nodes: ForwardNode[],
): Promise<boolean> {
    try {
        const actionName = isGroup ? 'send_group_forward_msg' : 'send_private_forward_msg';
        const params: Record<string, unknown> = { message: nodes };
        if (isGroup) {
            params.group_id = String(target);
        } else {
            params.user_id = String(target);
        }
        await ctx.actions.call(
            actionName as 'send_group_forward_msg',
            params as never,
            ctx.adapterName,
            ctx.pluginManager.config,
        );
        return true;
    } catch (error) {
        pluginState.logger.error('发送合并转发消息失败:', error);
        return false;
    }
}

// ==================== 权限检查 ====================

/**
 * 检查群聊中是否有管理员权限
 */
export function isAdmin(event: OB11Message): boolean {
    if (event.message_type !== 'group') return false;
    const role = (event.sender as Record<string, unknown>)?.role;
    return role === 'admin' || role === 'owner';
}

// ==================== 消息处理主函数 ====================

/**
 * 消息处理主函数
 * 在这里实现你的命令处理逻辑
 */
export async function handleMessage(ctx: NapCatPluginContext, event: OB11Message): Promise<void> {
    try {
        const rawMessage = event.raw_message || '';
        const messageType = event.message_type;
        const groupId = event.group_id;
        const userId = event.user_id;

        pluginState.ctx.logger.debug(`收到消息: ${rawMessage} | 类型: ${messageType}`);

        // 群消息：检查该群是否启用
        if (messageType === 'group' && groupId) {
            if (!pluginState.isGroupEnabled(String(groupId))) return;
        }

        // 检查命令前缀
        const prefix = pluginState.config.commandPrefix || '#猫猫';
        if (!rawMessage.startsWith(prefix)) return;

        // 解析命令参数
        const args = rawMessage.slice(prefix.length).trim().split(/\s+/);
        const subCommand = args[0]?.toLowerCase() || '';

        switch (subCommand) {
            case 'help': {
                const helpText = [
                    `[= 插件帮助 =]`,
                    `${prefix} help - 显示帮助信息`,
                    `${prefix} ping - 测试连通性`,
                    `${prefix} status - 查看运行状态`,
                    `${prefix} 重启 - 执行该命令五分钟后服务器将自动重启`,
                    `${prefix} 取消重启 - 在准备进行重启时发送该命令取消服务器重启`,
                ].join('\n');
                await sendReply(ctx, event, helpText);
                break;
            }

            case 'ping': {
                // 群消息检查 CD
                if (messageType === 'group' && groupId) {
                    const remaining = getCooldownRemaining(groupId, 'ping');
                    if (remaining > 0) {
                        await sendReply(ctx, event, `请等待 ${remaining} 秒后再试`);
                        return;
                    }
                }

                await sendReply(ctx, event, 'pong!');
                if (messageType === 'group' && groupId) setCooldown(groupId, 'ping');
                pluginState.incrementProcessed();
                break;
            }

            case 'status': {
                const statusText = [
                    `[= 插件状态 =]`,
                    `运行时长: ${pluginState.getUptimeFormatted()}`,
                    `今日处理: ${pluginState.stats.todayProcessed}`,
                    `总计处理: ${pluginState.stats.processed}`,
                ].join('\n');
                await sendReply(ctx, event, statusText);
                break;
            }
            
            case '重启': {
                if (rebootTimer) {
                    // 已有重启计划
                    const remaining = rebootStartTime
                        ? Math.ceil((rebootStartTime + REBOOT_DELAY_MS - Date.now()) / 1000)
                        : 0;
                    await sendReply(ctx, event,
                        `已有重启计划进行中，将在 ${formatTime(remaining)} 后执行。\n发送“${prefix} 取消重启”可取消。`
                    );
                    return;
                }

                // 启动新的重启倒计时
                rebootStartTime = Date.now();
                rebootGroupId = messageType === 'group' && groupId ? String(groupId) : null;

                await sendReply(ctx, event, `已收到重启指令，将在 5 分钟后执行重启脚本。\n发送“${prefix} 取消重启”可取消。`);

                rebootTimer = setTimeout(() => {
                    if (rebootTimer) {
                        executeReboot(ctx);
                    }
                }, REBOOT_DELAY_MS);
                break;
            }

            case '取消重启': {
                if (!rebootTimer) {
                    await sendReply(ctx, event, '当前没有进行中的重启计划。');
                    return;
                }
                clearRebootPlan();
                await sendReply(ctx, event, '已取消重启计划。');
                break;
            }

            default: {
                const what = [
                    `发的什么玩意。。(｡ŏ_ŏ)`,
                    `输入：${prefix} help 获取帮助`,
                ].join('\n');
                await sendReply(ctx, event, what);
                break;
            }
        }
    } catch (error) {
        pluginState.logger.error('处理消息时出错:', error);
    }
}