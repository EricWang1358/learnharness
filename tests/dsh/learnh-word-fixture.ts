import { crc32, deflateRawSync } from "node:zlib";

// An in-memory ZIP with one Word member, optionally using a data descriptor.
// Do not keep real study files or answers in the fixtures.
export function wordArchive(source: string, { stored = false, descriptor = true, name = "word/document.xml" } = {}) {
	const path = Buffer.from(name);
	const data = Buffer.from(source);
	const payload = stored ? data : deflateRawSync(data);
	const local = Buffer.alloc(30);
	local.writeUInt32LE(0x04034b50);
	local.writeUInt16LE(20, 4);
	local.writeUInt16LE(descriptor ? 8 : 0, 6);
	local.writeUInt16LE(stored ? 0 : 8, 8);
	local.writeUInt16LE(path.length, 26);
	const metrics = Buffer.alloc(12);
	metrics.writeUInt32LE(crc32(data));
	metrics.writeUInt32LE(payload.length, 4);
	metrics.writeUInt32LE(data.length, 8);
	if (!descriptor) metrics.copy(local, 14);
	const contents = Buffer.concat([local, path, payload, descriptor ? metrics : Buffer.alloc(0)]);
	const central = Buffer.alloc(46);
	central.writeUInt32LE(0x02014b50);
	local.copy(central, 6, 4, 14);
	metrics.copy(central, 16);
	central.writeUInt16LE(path.length, 28);
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50);
	end.writeUInt16LE(1, 8);
	end.writeUInt16LE(1, 10);
	end.writeUInt32LE(central.length + path.length, 12);
	end.writeUInt32LE(contents.length, 16);
	return Buffer.concat([contents, central, path, end]);
}

export const examSource = [
	"数据结构期末试卷 A", "一、单选题", "1、入栈 3、6、9 后，最先弹出哪个数？3分A、3B、6C、9D、无法判断", "答案：C",
	"2、数组下标从零开始，长度为 8 时最后一个下标是？3分A、8B、7C、6", "答案：B",
	"判断题1、二分查找可以直接用于任意无序数组。2分A、对B、错", "答案：B",
	"简答题", "1、用队列模拟打印任务。若中途新增任务，如何保证先到先印？", "参考答案：从队尾加入任务，从队首取出下一项。",
	"2、下面的循环会执行几次？", "for (i=1; i", "参考答案：需要核实原题。",
	"数据结构期末试卷 B", "多选题", "第 1 题 哪些是线性结构？", "A. 栈", "B. 二叉树", "C. 队列", "答案：A、C",
	"填空题", "1、先进先出的结构称为____。", "答案：队列",
].join("\n");

export const examXml = (body = examSource.split("\n").map(line => "<w:t>" + line + "</w:t>").join("<w:br/>")) =>
	'<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
	"<w:body><w:p><w:r>" + body + "</w:r></w:p></w:body></w:document>";
