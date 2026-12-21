/** The ZIP is only a transport envelope. Fixed ASCII names let Android's
 * stock file manager unpack it even when the course title contains slashes,
 * punctuation, emoji or a name that is reserved on Windows. No paths,
 * source timestamps, platform attributes or workspace identifiers are copied. */
const utf8 = new TextEncoder();
const crcTable = Uint32Array.from({ length: 256 }, (_, index) => {
	let n = index;
	for (let i = 0; i < 8; i++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
	return n;
});

function crc32(bytes: Uint8Array) {
	let n = 0xffffffff;
	for (const b of bytes) n = crcTable[(n ^ b) & 255]! ^ (n >>> 8);
	return (n ^ 0xffffffff) >>> 0;
}

// Only four in-memory files, all bounded by the validated pack and bundled
// assets. Use standard raw DEFLATE for text, never recompress the plugin.
async function encode(bytes: Uint8Array<ArrayBuffer>, compress: boolean) {
	if (compress && typeof CompressionStream === "function") {
		// Some webviews only implement zlib-wrapped deflate, which ZIP can't use.
		let compressor: CompressionStream;
		try {
			compressor = new CompressionStream("deflate-raw");
		} catch (error) {
			if (error instanceof TypeError) return { method: 0, content: bytes };
			throw error;
		}
		const stream = new Blob([bytes]).stream().pipeThrough(compressor);
		const compressed = new Uint8Array(await new Response(stream).arrayBuffer());
		if (compressed.length < bytes.length) return { method: 8, content: compressed };
	}
	return { method: 0, content: bytes };
}

function instructions(plugin: string, english: boolean) {
	const lines = english ? [
		"LearnH · Study on your phone (optional beta)", "",
		"Progress does not sync automatically. Keep the original pack to use a review list on your computer.",
		"Keep this folder private. The pack may include solutions and study materials.",
		"Open LearnH.html in your browser to study offline. Before closing, save a review list from Records.", "",
		"Android · DSH Go 2.2.0 or 2.1.2",
		"1. Select This phone and start the local engine. If LearnH is installed, skip to step 3.",
		"2. In Settings > Plugins > Installed, import " + plugin + " without extracting it. Only install a trusted package. Restart the engine when prompted.",
		"3. Open All features > Study and import LearnH.json. The file goes to the connected DSH host.",
		"4. Keep LearnH.json on your computer. Use the review list from Results to select questions later.",
		"If a file is missing from Recent, open the file picker menu, choose Downloads and open the extracted folder. List view shows file names more clearly.",
		"Only request an AI explanation if you want to send the current question and your answer to your model.",
	] : [
		"LearnH 随身练习（Beta 测试版 · 可选）", "",
		"练习进度不会自动同步。请保留原题单，回到电脑后可按手机复习清单选题。",
		"文件可能包含答案和资料，请只发给自己的设备。解开外层 ZIP 即可。",
		"想马上练习，用浏览器打开 LearnH.html。关闭前可在「记录」保存复习清单。", "",
		"想自动续练或请 AI 讲解，可使用安卓 DSH Go 2.2.0 或 2.1.2。",
		"1. 选择「本机」并启动引擎。已装好 LearnH 的话，直接从第 3 步开始。",
		"2. 在「设置 → 插件 → 已安装 → 从本地导入」选择 " + plugin + "，不要解开它。确认包的来源可信再安装，等当前回复结束后按提示重启引擎。",
		"3. 在「全部功能 → 随身练习」选择「导入题单或资料」，打开 LearnH.json。文件会发到当前 DSH 主机。",
		"4. 电脑上保留 LearnH.json。可在「查看练习记录」复制复习清单，带回电脑挑题。",
		"「最近」找不到文件时，点左上角菜单，进「下载」打开解压后的文件夹。切到列表视图更容易看清文件名。",
		"请求 AI 讲解前请核对提示。确认后会将当前题目和你的回答等内容发给所选模型。",
	];
	return utf8.encode("\ufeff" + lines.join("\r\n") + "\r\n");
}

export async function phoneArchive(json: string, html: string, plugin: { name: string; bytes: Uint8Array<ArrayBuffer> }, english: boolean) {
	if (!/^dsh-go-learnh-\d+\.\d+\.\d+\.tgz$/.test(plugin.name) || plugin.name.length > 80 ||
		!plugin.bytes.length || plugin.bytes.length > 1_500_000) throw new Error("Invalid phone asset");
	const files = [
		{ name: "01-Start.txt", bytes: instructions(plugin.name, english) },
		{ name: "LearnH.json", bytes: utf8.encode(json) },
		{ name: "LearnH.html", bytes: utf8.encode(html) },
		plugin,
	];
	const local: Uint8Array<ArrayBuffer>[] = [], directory: Uint8Array<ArrayBuffer>[] = [];
	// Android's Recent view can hide files extracted with the ZIP epoch.
	// Include only the export day, shared by all entries. Leave the time zero.
	const now = new Date();
	const year = Math.max(1980, Math.min(2107, now.getFullYear()));
	const dosDay = ((year - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
	let start = 0, directorySize = 0;
	for (const entry of files) {
		if (entry.bytes.length > 7 * 1024 * 1024) throw new Error("Phone pack too large");
		const filename = utf8.encode(entry.name);
		const { method, content } = await encode(entry.bytes, entry !== plugin);
		const record = new DataView(new ArrayBuffer(30));
		record.setUint32(0, 0x04034b50, true);
		record.setUint16(4, 20, true);
		record.setUint16(8, method, true);
		record.setUint16(12, dosDay, true);
		record.setUint32(14, crc32(entry.bytes), true);
		record.setUint32(18, content.length, true);
		record.setUint32(22, entry.bytes.length, true);
		record.setUint16(26, filename.length, true);
		const header = new Uint8Array(record.buffer);
		local.push(header, filename, content);
		const index = new DataView(new ArrayBuffer(46));
		index.setUint32(0, 0x02014b50, true);
		index.setUint16(4, 20, true);
		new Uint8Array(index.buffer).set(header.subarray(4), 6);
		index.setUint32(42, start, true);
		directory.push(new Uint8Array(index.buffer), filename);
		start += header.length + filename.length + content.length;
		directorySize += index.byteLength + filename.length;
	}
	const end = new DataView(new ArrayBuffer(22));
	end.setUint32(0, 0x06054b50, true);
	end.setUint16(8, files.length, true);
	end.setUint16(10, files.length, true);
	end.setUint32(12, directorySize, true);
	end.setUint32(16, start, true);
	return new Uint8Array(await new Blob([...local, ...directory, end.buffer]).arrayBuffer());
}
