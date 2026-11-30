import { NextRequest, NextResponse } from 'next/server';
import Anthropic from '@anthropic-ai/sdk';
import { del } from '@vercel/blob';
import { resolveRegime } from '@/lib/regimes';

interface UploadedBlob {
  url: string;
  contentType: string;
  name: string;
}

interface GenerateRequestBody {
  regime?: string;
  projectBrief?: string;
  files?: UploadedBlob[];
}

const TEXT_CONTENT_TYPES = new Set([
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-excel',
  'text/csv',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'text/plain',
]);

export async function POST(request: NextRequest) {
  let body: GenerateRequestBody;
  try {
    body = (await request.json()) as GenerateRequestBody;
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const { projectBrief, regime: regimeId, files = [] } = body;
  const regime = resolveRegime(regimeId ?? null);
  const blobToken = process.env.BLOB_READ_WRITE_TOKEN;

  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    return NextResponse.json(
      { error: 'Server is missing ANTHROPIC_API_KEY. Set it on the Vercel project.' },
      { status: 500 },
    );
  }

  const client = new Anthropic({ apiKey });

  try {
    const content: Anthropic.Messages.ContentBlockParam[] = [];

    if (projectBrief) {
      content.push({
        type: 'text',
        text: `PROJECT BRIEF / ADDITIONAL CONTEXT:\n${projectBrief}`,
      });
    }

    for (const file of files) {
      const res = await fetch(file.url);
      if (!res.ok) {
        throw new Error(`Failed to fetch uploaded file ${file.name}: ${res.status}`);
      }
      const buf = Buffer.from(await res.arrayBuffer());
      const base64 = buf.toString('base64');
      const contentType = file.contentType || 'application/octet-stream';

      if (contentType === 'application/pdf') {
        content.push({
          type: 'document',
          source: {
            type: 'base64',
            media_type: 'application/pdf',
            data: base64,
          },
        } as unknown as Anthropic.Messages.ContentBlockParam);
      } else if (contentType.startsWith('image/')) {
        const mediaType = contentType as 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp';
        content.push({
          type: 'image',
          source: {
            type: 'base64',
            media_type: mediaType,
            data: base64,
          },
        });
      } else if (TEXT_CONTENT_TYPES.has(contentType)) {
        content.push({
          type: 'text',
          text: `FILE: ${file.name}\n\n${buf.toString('utf-8')}`,
        });
      } else {
        try {
          content.push({
            type: 'text',
            text: `FILE: ${file.name}\n\n${buf.toString('utf-8')}`,
          });
        } catch {
          // Skip files we can't read
        }
      }
    }

    if (content.length === 0) {
      content.push({
        type: 'text',
        text: 'No documents provided. Generate a standard comprehensive checklist for a typical commercial refurbishment project.',
      });
    }

    content.push({
      type: 'text',
      text: `\n\nBased on the above documents, generate a site-specific ${regime.label} inspection checklist. Return ONLY valid JSON matching the required structure. No markdown, no code blocks, just raw JSON.`,
    });

    try {
      const response = await client.messages
        .stream({
          model: 'claude-sonnet-5-5',
          max_tokens: 32000,
          system: regime.systemPrompt,
          messages: [{ role: 'user', content }],
        })
        .finalMessage();

      const responseText = response.content
        .filter((block): block is Anthropic.Messages.TextBlock => block.type === 'text')
        .map((block) => block.text)
        .join('');

      let jsonStr = responseText.trim();
      if (jsonStr.startsWith('```')) {
        jsonStr = jsonStr.replace(/^```(?:json)?\n?/, '').replace(/\n?```$/, '');
      }

      const checklist = JSON.parse(jsonStr);

      return NextResponse.json({
        success: true,
        checklist,
        regime: regime.id,
        usage: {
          inputTokens: response.usage.input_tokens,
          outputTokens: response.usage.output_tokens,
        },
      });
    } finally {
      // Always clean up uploaded blobs — don't leak storage on either success or failure.
      if (blobToken && files.length > 0) {
        await Promise.allSettled(
          files.map((f) => del(f.url, { token: blobToken })),
        );
      }
    }
  } catch (error: unknown) {
    console.error('Generate checklist error:', error);
    const message = error instanceof Error ? error.message : 'Failed to generate checklist';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
