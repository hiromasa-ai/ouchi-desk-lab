import { defineCollection } from 'astro:content';
import { glob } from 'astro/loaders';
import { z } from 'astro/zod';

const blog = defineCollection({
	// 公開記事専用フォルダ（アフィリエイト自走スタジオから自動書き出し）
	loader: glob({ base: './src/content/posts', pattern: '**/*.{md,mdx}' }),
	schema: z.object({
		title: z.string(),
		description: z.string(),
		pubDate: z.coerce.date(),
		updatedDate: z.coerce.date().optional(),
		heroImage: z.string().optional(),
		category: z.string().optional(),
		tags: z.array(z.string()).default([]),
		prDisclosure: z.boolean().default(true),
		draft: z.boolean().default(false),
	}),
});

export const collections = { blog };
