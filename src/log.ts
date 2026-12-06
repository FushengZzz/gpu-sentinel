// 延迟日志（M3 重构）：commit 成功后才输出。
//
// 为什么需要它？——pi-durable 的 commit 回调可能被【重跑】（阶段重跑语义），
// 而且回调抛错会让整个提交回滚。所以回调里不能有副作用（打印、网络、计数）。
// 但业务又需要在提交成功后输出"这一拍干了什么"。
//
// 用法：
//   const log = new DeferredLog();
//   await runtime.commit(async (tx) => {
//       log.reset();          // 重跑时先清空，避免上一轮的残留
//       log.add("...");
//       return nextState;
//   }, context);
//   log.flush();              // 提交成功后才真正打印
//
// 为什么不是一个高阶函数？——三处调用点的阶段签名、返回状态各不相同，
// 高阶函数要传一堆泛型参数，反而比这五行的类更难读。

export class DeferredLog {
	#lines: string[] = [];

	/** commit 回调开头调用：重跑时清空上一轮的残留。 */
	reset(): void {
		this.#lines.length = 0;
	}

	add(line: string): void {
		this.#lines.push(line);
	}

	/** commit 成功后调用：真正输出。 */
	flush(): void {
		for (const line of this.#lines) console.log(line);
	}
}
