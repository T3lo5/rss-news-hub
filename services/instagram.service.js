import { chat, pickProvider, listConfiguredProviders, __getAiConfig, __setAiConfig } from './ai.service.js';
import { withRetry } from './net.js';
import { resolveAiConfig } from './user-config.service.js';

const INSTAGRAM_SYSTEM_PROMPT = `
You are an expert Instagram content creator specializing in carousel posts for tech/social media audiences.

Your task: Given a topic or news article, create an engaging Instagram carousel post.

RESPONSE FORMAT (JSON only):
{
  "caption": "The full Instagram caption with hashtags, emojis, and line breaks. Max 2200 chars.",
  "images": [
    {
      "prompt": "Detailed image generation prompt for this slide. Be specific about style, composition, colors, text overlays.",
      "slideNumber": 1,
      "slideType": "cover|content|quote|stats|cta|closing",
      "description": "Brief description of what this slide shows"
    }
  ],
  "recommendedHashtags": ["hashtag1", "hashtag2", ...],
  "optimalPostTime": "Suggested time to post (e.g., 'Weekday 11am or 7pm')"
}

GUIDELINES:
- Carousel should have 3-8 slides (you decide based on content depth)
- Slide types: cover (title/hook), content (main info), quote (key insight), stats (data), cta (call to action), closing (follow/engage)
- Caption: engaging hook, valuable content, clear CTA, relevant hashtags (5-15)
- Image prompts: detailed, specific, Instagram-ready (1080x1080 or 1080x1350), include text overlay suggestions
- Tone: professional yet accessible, tech-savvy audience
- Language: Portuguese (PT-BR) unless specified otherwise

EXAMPLE SLIDE TYPES:
1. Cover: Bold title, hook, brand colors
2. Content: Key points, icons, clean layout
3. Quote: Impactful statement, attribution
4. Stats: Charts, numbers, percentages
5. CTA: Action-oriented, clear instruction
6. Closing: Brand, follow reminder, engagement question
`;

async function getAiProvider(userId) {
  const providers = listConfiguredProviders();
  if (providers.length === 0) {
    throw new Error('No AI provider configured');
  }

  // Prefer SenseNova for image generation capability
  const sensenova = providers.find(p => p.name === 'sensenova');
  const openai = providers.find(p => p.name === 'openai');
  
  if (sensenova) return { name: 'sensenova', cfg: sensenova.cfg };
  if (openai) return { name: 'openai', cfg: openai.cfg };
  
  return providers[0];
}

export async function generateInstagramPost(input, options = {}) {
  const {
    topic,
    newsItem,
    language = 'pt',
    provider: preferredProvider = 'auto',
    userId = null,
    maxSlides = 8,
    minSlides = 3,
  } = input;

  // Build user content based on input
  let userContent;
  if (newsItem) {
    userContent = `Create an Instagram carousel post based on this news article:
    
Title: ${newsItem.title}
Source: ${newsItem.source}
Link: ${newsItem.link}
Description: ${newsItem.description || ''}
Content: ${newsItem.content || ''}

Language: ${language}
Min slides: ${minSlides}
Max slides: ${maxSlides}`;
  } else if (topic) {
    userContent = `Create an Instagram carousel post about: ${topic}
    
Language: ${language}
Min slides: ${minSlides}
Max slides: ${maxSlides}`;
  } else {
    throw new Error('Either topic or newsItem is required');
  }

  // Resolve AI config
  let resolvedConfig;
  if (userId) {
    resolvedConfig = await resolveAiConfig(userId);
  }

  let aiConfig;
  if (resolvedConfig) {
    const prevConfig = __getAiConfig();
    aiConfig = resolvedConfig;
    __setAiConfig(resolvedConfig);
  }

  try {
    // Get provider
    let selectedProvider;
    if (preferredProvider && preferredProvider !== 'auto') {
      selectedProvider = pickProvider(preferredProvider);
      if (!selectedProvider) {
        throw new Error(`Provider ${preferredProvider} not configured`);
      }
    } else {
      const provider = await getAiProvider(userId);
      selectedProvider = provider.cfg;
    }

    // Generate the post structure
    const systemPrompt = INSTAGRAM_SYSTEM_PROMPT;
    const response = await chatWithConfig(selectedProvider, systemPrompt, userContent);

    // Parse JSON response
    let postData;
    try {
      // Extract JSON from response (handle potential markdown code blocks)
      const jsonMatch = response.match(/\{[\s\S]*\}/);
      const jsonStr = jsonMatch ? jsonMatch[0] : response;
      postData = JSON.parse(jsonStr);
    } catch (parseErr) {
      console.error('Failed to parse Instagram post JSON:', response);
      throw new Error('AI returned invalid JSON format');
    }

    // Validate and sanitize
    postData.caption = postData.caption?.slice(0, 2200) || '';
    postData.images = Array.isArray(postData.images) ? postData.images.slice(0, maxSlides) : [];
    postData.recommendedHashtags = Array.isArray(postData.recommendedHashtags) ? postData.recommendedHashtags : [];
    postData.optimalPostTime = postData.optimalPostTime || 'Weekday 11am or 7pm';

    // Ensure minimum slides
    if (postData.images.length < minSlides) {
      // Add generic slides if needed
      while (postData.images.length < minSlides) {
        postData.images.push({
          prompt: `Instagram carousel slide about ${topic || newsItem?.title || 'the topic'}, professional tech aesthetic, clean design, 1080x1080`,
          slideNumber: postData.images.length + 1,
          slideType: 'content',
          description: `Additional content slide ${postData.images.length + 1}`
        });
      }
    }

    return {
      caption: postData.caption,
      images: postData.images,
      recommendedHashtags: postData.recommendedHashtags,
      optimalPostTime: postData.optimalPostTime,
      metadata: {
        topic: topic || newsItem?.title,
        language,
        slideCount: postData.images.length,
        generatedAt: new Date().toISOString(),
      }
    };
  } finally {
    if (resolvedConfig) {
      __setAiConfig(aiConfig);
    }
  }
}

// Helper to call chat with specific config (copied from ai.service.js pattern)
async function chatWithConfig(cfg, systemPrompt, userContent) {
  if (cfg.sdk === 'openai') {
    const OpenAI = (await import('openai')).default;
    const client = new OpenAI({
      baseURL: cfg.baseUrl,
      apiKey: cfg.apiKey,
    });
    const completion = await client.chat.completions.create({
      model: cfg.model,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userContent },
      ],
      temperature: 0.7,
    });
    return completion.choices?.[0]?.message?.content || '';
  }

  const res = await withRetry(() =>
    fetch(`${cfg.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: cfg.model,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userContent },
        ],
        temperature: 0.7,
      }),
    })
  );

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`AI API error ${res.status}: ${text.slice(0, 200)}`);
  }

  const data = await res.json();
  return data.choices?.[0]?.message?.content || '';
}

export async function generateInstagramImages(imagePrompts, options = {}) {
  const {
    provider: preferredProvider = 'auto',
    userId = null,
    size = '1024x1024',
    quality = 'standard',
    style = 'vivid',
  } = options;

  // Find a provider that supports image generation
  const providers = listConfiguredProviders();
  let imageProvider = null;

  // Priority: SenseNova (has U1.6-lite), OpenAI (has DALL-E)
  for (const p of providers) {
    if (p.name === 'sensenova' || p.name === 'openai') {
      imageProvider = p;
      break;
    }
  }

  if (!imageProvider) {
    throw new Error('No image generation provider available (need SenseNova or OpenAI)');
  }

  const images = [];
  for (const promptData of imagePrompts) {
    try {
      const response = await fetch(`${imageProvider.cfg.baseUrl}/images/generations`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${imageProvider.cfg.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: imageProvider.name === 'sensenova' 
            ? (promptData.model || 'sensenova-u1.6-lite')
            : (promptData.model || 'dall-e-3'),
          prompt: promptData.prompt,
          n: 1,
          size,
          response_format: 'url',
          quality,
          style,
        }),
      });

      if (!response.ok) {
        const error = await response.text();
        console.error(`Image generation failed for slide ${promptData.slideNumber}:`, error);
        images.push({
          slideNumber: promptData.slideNumber,
          url: null,
          error: `Generation failed: ${error}`,
          prompt: promptData.prompt,
        });
        continue;
      }

      const data = await response.json();
      images.push({
        slideNumber: promptData.slideNumber,
        url: data.data?.[0]?.url || null,
        revisedPrompt: data.data?.[0]?.revised_prompt || promptData.prompt,
        prompt: promptData.prompt,
        slideType: promptData.slideType,
        description: promptData.description,
      });
    } catch (err) {
      console.error(`Image generation error for slide ${promptData.slideNumber}:`, err);
      images.push({
        slideNumber: promptData.slideNumber,
        url: null,
        error: err.message,
        prompt: promptData.prompt,
      });
    }
  }

  return images;
}

export async function createFullInstagramPost(input, options = {}) {
  const {
    generateImages = true,
    ...postOptions
  } = options;

  // Step 1: Generate post structure (caption + image prompts)
  const post = await generateInstagramPost(input, postOptions);

  // Step 2: Generate images if requested
  if (generateImages && post.images.length > 0) {
    const generatedImages = await generateInstagramImages(post.images, options);
    post.images = generatedImages;
  }

  return post;
}