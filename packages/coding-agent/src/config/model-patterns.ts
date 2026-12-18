/** Split selector lists without splitting an official bracket-parameter model id. */
export function normalizeModelPatternList(value: string | string[] | undefined): string[] {
	if (!value) return [];
	const patterns: string[] = [];
	for (const entry of Array.isArray(value) ? value : [value]) {
		let start = 0;
		let brackets = 0;
		for (let index = 0; index < entry.length; index++) {
			if (entry[index] === "[") brackets++;
			else if (entry[index] === "]") brackets = Math.max(0, brackets - 1);
			else if (entry[index] === "," && brackets === 0) {
				patterns.push(entry.slice(start, index).trim());
				start = index + 1;
			}
		}
		patterns.push(entry.slice(start).trim());
	}
	return patterns.filter(Boolean);
}
