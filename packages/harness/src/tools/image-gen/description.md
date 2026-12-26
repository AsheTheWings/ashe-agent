Generate or edit an image using the configured image generation backend.

- Omit reference inputs to generate a new image from `prompt`.
- Pass `referenced_image_paths` (up to 5 local PNG/JPEG/WebP files) OR `num_last_images_to_include` (`1`–`5` recent inline tool-result images from the session) to edit/guide generation. These two options are mutually exclusive.
- Set `transparent_background: true` for transparent PNG/WebP output (default `false`).
- Set `size` to `"auto"` (default) or a provider-supported size string (e.g. `"1024x1024"`, `"1536x1024"`, `"1024x1536"`).

The generated image is saved to disk and returned inline (when the active model accepts image input) alongside an `output_hint` containing the saved path and exact markdown embed syntax. Inspect the result first, then include that markdown embed in your reply only when you want to show the image to the user (omit it for rejected drafts or internal assets). When showing multiple images together (such as variations, options, or a set), place their Markdown embeds consecutively without inserting filler headings, labels, or descriptions between them; only place text between images when each genuinely needs separate commentary.
