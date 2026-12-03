const db = require("../config/db_settings");
const { body, validationResult } = require("express-validator");
const { PutObjectCommand } = require("@aws-sdk/client-s3");
const spacesClient = require("../config/spacesConfig");
const path = require("path");
const sanitizeHtml = require("sanitize-html");
const { parsePagination, paginatedResponse } = require("../utils/pagination");

const BLOG_SANITIZE_OPTIONS = {
  allowedTags: [
    "p", "br", "strong", "em", "h1", "h2", "h3", "h4", "h5", "h6",
    "span", "a", "ul", "ol", "li", "blockquote", "div", "img",
    "table", "tr", "td", "th", "tbody", "thead", "caption",
  ],
  allowedAttributes: {
    a: ["href", "rel", "target"],
    span: ["style", "class"],
    p: ["style", "class"],
    div: ["style", "class"],
    img: ["src", "alt", "width", "height"],
    table: ["style", "class"],
    tr: ["style", "class"],
    td: ["style", "class"],
    th: ["style", "class"],
  },
  allowedStyles: {
    "*": {
      "background-color": [/^rgba?\(\d+,\s*\d+,\s*\d+(,\s*[\d.]+)?\)$/],
      color: [/^rgba?\(\d+,\s*\d+,\s*\d+(,\s*[\d.]+)?\)$/],
    },
  },
};

const toSlug = (title = "") =>
  String(title)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)/g, "");

const parseBlogRow = (blog) => {
  let tags = [];
  if (Array.isArray(blog.tags)) {
    tags = blog.tags;
  } else if (typeof blog.tags === "string" && blog.tags) {
    try {
      tags = JSON.parse(blog.tags);
    } catch (_) {
      tags = [];
    }
  }
  return {
    ...blog,
    tags,
    slug: toSlug(blog.title),
    date: blog.published_at
      ? new Date(blog.published_at).toISOString().split("T")[0]
      : null,
  };
};

// Create a new blog post (Admin only)
const createBlog = async (req, res) => {
  try {
    if (req.body.tags && typeof req.body.tags === "string") {
      try {
        req.body.tags = JSON.parse(req.body.tags);
      } catch (err) {
        return res.status(400).json({
          errors: [{ msg: "Tags must be a valid JSON array", path: "tags" }],
        });
      }
    }

    await body("title").notEmpty().withMessage("Title is required").isLength({ max: 255 }).run(req);
    await body("excerpt").notEmpty().withMessage("Excerpt is required").run(req);
    await body("content").notEmpty().withMessage("Content is required").run(req);
    await body("category").notEmpty().withMessage("Category is required").isLength({ max: 50 }).run(req);
    await body("author").notEmpty().withMessage("Author is required").isLength({ max: 100 }).run(req);
    await body("author_bio").optional().isLength({ max: 500 }).run(req);
    await body("status").isIn(["draft", "published"]).withMessage("Status must be either 'draft' or 'published'").run(req);
    await body("read_time").optional().isLength({ max: 20 }).run(req);
    await body("tags").isArray().withMessage("Tags must be an array").run(req);
    await body("is_featured").optional().isBoolean().withMessage("Featured must be a boolean").run(req);

    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ errors: errors.array() });
    }

    const {
      title,
      excerpt,
      content,
      category,
      author,
      author_bio,
      status,
      read_time,
      tags = [],
      is_featured = false,
    } = req.body;

    const cleanContent = sanitizeHtml(content, BLOG_SANITIZE_OPTIONS);
    if (!cleanContent.trim()) {
      return res.status(400).json({
        errors: [{ msg: "Content is required after sanitization", path: "content" }],
      });
    }

    let imageUrl = null;
    if (req.file) {
      const fileExtension = path.extname(req.file.originalname).toLowerCase();
      if (![".jpg", ".jpeg", ".png", ".webp"].includes(fileExtension)) {
        return res.status(400).json({ message: "Only JPG, JPEG, PNG, or WEBP files are allowed" });
      }

      const fileName = `blogs/${Date.now()}-${req.file.originalname}`;
      await spacesClient.send(
        new PutObjectCommand({
          Bucket: "igrowbig",
          Key: fileName,
          Body: req.file.buffer,
          ACL: "public-read",
          ContentType: req.file.mimetype,
        })
      );
      imageUrl = `https://igrowbig.blr1.digitaloceanspaces.com/${fileName}`;
    }

    const now = new Date();
    const published_at = status === "published" ? now : null;
    const isFeaturedNumeric = is_featured ? 1 : 0;

    const blog = await db.insert("tbl_blogs", {
      title,
      excerpt,
      content: cleanContent,
      category,
      image: imageUrl,
      author,
      author_bio,
      status,
      read_time,
      tags: JSON.stringify(tags),
      is_featured: isFeaturedNumeric,
      published_at,
      created_at: now,
      updated_at: now,
    });

    res.status(201).json({
      message: "Blog created successfully",
      blog: {
        id: blog.insertId,
        title,
        slug: toSlug(title),
        excerpt,
        content: cleanContent,
        category,
        image: imageUrl,
        author,
        author_bio,
        status,
        read_time,
        tags,
        is_featured,
        likes: 0,
        shares: 0,
        comments: 0,
        created_at: now,
        updated_at: now,
        published_at,
        date: published_at ? published_at.toISOString().split("T")[0] : null,
      },
    });
  } catch (err) {
    console.error("Error in createBlog:", err);
    res.status(500).json({ message: "Internal Server Error", error: err.message });
  }
};

// Update an existing blog post (Admin only)
const updateBlog = async (req, res) => {
  try {
    const blogId = parseInt(req.params.id, 10);
    if (!req.params.id || isNaN(blogId)) {
      return res.status(400).json({ message: "Invalid or missing blog ID" });
    }

    if (req.body.tags && typeof req.body.tags === "string") {
      try {
        req.body.tags = JSON.parse(req.body.tags);
      } catch (_) {}
    }

    await body("title").optional().isLength({ max: 255 }).run(req);
    await body("excerpt").optional().notEmpty().run(req);
    await body("content").optional().notEmpty().run(req);
    await body("category").optional().isLength({ max: 50 }).run(req);
    await body("author").optional().isLength({ max: 100 }).run(req);
    await body("author_bio").optional().isLength({ max: 500 }).run(req);
    await body("status").optional().isIn(["draft", "published"]).run(req);
    await body("read_time").optional().isLength({ max: 20 }).run(req);
    await body("tags").optional().isArray().run(req);
    await body("is_featured").optional().isBoolean().run(req);

    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ errors: errors.array() });
    }

    const blog = await db.select("tbl_blogs", "*", "id = ?", [blogId]);
    if (!blog) {
      return res.status(404).json({ message: "Blog not found" });
    }

    const {
      title,
      excerpt,
      content,
      category,
      author,
      author_bio,
      status,
      read_time,
      tags,
      is_featured,
    } = req.body;

    const cleanContent = content ? sanitizeHtml(content, BLOG_SANITIZE_OPTIONS) : blog.content;

    let imageUrl = blog.image;
    if (req.file) {
      const fileExtension = path.extname(req.file.originalname).toLowerCase();
      if (![".jpg", ".jpeg", ".png", ".webp"].includes(fileExtension)) {
        return res.status(400).json({ message: "Only JPG, JPEG, PNG, or WEBP files are allowed" });
      }

      const fileName = `blogs/${Date.now()}-${req.file.originalname}`;
      await spacesClient.send(
        new PutObjectCommand({
          Bucket: "igrowbig",
          Key: fileName,
          Body: req.file.buffer,
          ACL: "public-read",
          ContentType: req.file.mimetype,
        })
      );
      imageUrl = `https://igrowbig.blr1.digitaloceanspaces.com/${fileName}`;
    }

    const updateData = {};
    if (title) updateData.title = title;
    if (excerpt) updateData.excerpt = excerpt;
    if (content) updateData.content = cleanContent;
    if (category) updateData.category = category;
    if (imageUrl !== blog.image) updateData.image = imageUrl;
    if (author) updateData.author = author;
    if (author_bio !== undefined) updateData.author_bio = author_bio;
    if (status) {
      updateData.status = status;
      updateData.published_at =
        status === "published" && !blog.published_at ? new Date() : blog.published_at;
    }
    if (read_time !== undefined) updateData.read_time = read_time;
    if (tags) updateData.tags = JSON.stringify(tags);
    if (typeof is_featured === "boolean") updateData.is_featured = is_featured ? 1 : 0;
    updateData.updated_at = new Date();

    await db.update("tbl_blogs", updateData, "id = ?", [blogId]);

    const merged = parseBlogRow({
      ...blog,
      ...updateData,
    });

    res.json({
      message: "Blog updated successfully",
      blog: merged,
    });
  } catch (err) {
    console.error("Error in updateBlog:", err);
    res.status(500).json({ message: "Internal Server Error", error: err.message });
  }
};

// Delete a blog post (Admin only)
const deleteBlog = async (req, res) => {
  try {
    const blogId = parseInt(req.params.id, 10);
    if (!req.params.id || isNaN(blogId)) {
      return res.status(400).json({ message: "Invalid or missing blog ID" });
    }

    const result = await db.delete("tbl_blogs", "id = ?", [blogId]);
    if (result.affected_rows === 0) {
      return res.status(404).json({ message: "Blog not found" });
    }

    res.json({ message: "Blog deleted successfully" });
  } catch (err) {
    console.error("Error in deleteBlog:", err);
    res.status(500).json({ message: "Internal Server Error", error: err.message });
  }
};

// Get all blog posts (Public sees published; Authenticated Admin sees all incl. drafts)
const getAllBlogs = async (req, res) => {
  try {
    const isAdmin = !!req.admin;
    const { page, limit, offset } = parsePagination(req.query, {
      defaultLimit: 20,
      maxLimit: 100,
    });

    const conditions = [];
    const params = [];

    if (!isAdmin) {
      conditions.push("status = ?");
      params.push("published");
    } else if (req.query.status && ["draft", "published"].includes(req.query.status)) {
      conditions.push("status = ?");
      params.push(req.query.status);
    }

    if (req.query.category && req.query.category !== "all") {
      conditions.push("category = ?");
      params.push(req.query.category);
    }

    if (typeof req.query.search === "string" && req.query.search.trim()) {
      const like = `%${req.query.search.trim()}%`;
      conditions.push("(title LIKE ? OR excerpt LIKE ? OR author LIKE ?)");
      params.push(like, like, like);
    }

    const whereClause = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const columns = isAdmin
      ? "id, title, excerpt, content, category, image, author, author_bio, status, read_time, tags, is_featured, likes, shares, comments, created_at, updated_at, published_at"
      : "id, title, excerpt, category, image, author, author_bio, status, read_time, tags, is_featured, likes, shares, comments, created_at, updated_at, published_at";

    const [countRow, blogs] = await Promise.all([
      db.queryOne(`SELECT COUNT(*) AS count FROM tbl_blogs ${whereClause}`, params),
      db.queryAll(
        `SELECT ${columns}
         FROM tbl_blogs
         ${whereClause}
         ORDER BY COALESCE(published_at, created_at) DESC
         LIMIT ? OFFSET ?`,
        [...params, limit, offset]
      ),
    ]);

    const total = countRow?.count || 0;
    const parsedBlogs = blogs.map(parseBlogRow);

    res.json({
      blogs: parsedBlogs,
      pagination: paginatedResponse(parsedBlogs, total, page, limit).pagination,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Internal Server Error" });
  }
};

// Get a specific blog post by numeric ID or slug
const getBlogById = async (req, res) => {
  try {
    const { id } = req.params;
    const isAdmin = !!req.admin;

    let blog = null;
    if (/^\d+$/.test(id)) {
      blog = await db.select(
        "tbl_blogs",
        "id, title, excerpt, content, category, image, author, author_bio, status, read_time, tags, is_featured, likes, shares, comments, created_at, updated_at, published_at",
        "id = ?",
        [parseInt(id, 10)]
      );
    } else {
      const whereClause = isAdmin ? "1=1" : "status = 'published'";
      const rows = await db.queryAll(
        `SELECT id, title, excerpt, content, category, image, author, author_bio, status, read_time, tags, is_featured, likes, shares, comments, created_at, updated_at, published_at
         FROM tbl_blogs WHERE ${whereClause}
         ORDER BY COALESCE(published_at, created_at) DESC`
      );
      blog = rows.find((b) => toSlug(b.title) === id) || null;
    }

    if (!blog) {
      return res.status(404).json({ message: "Blog not found" });
    }
    if (!isAdmin && blog.status !== "published") {
      return res.status(403).json({ message: "Access denied" });
    }

    res.json({ blog: parseBlogRow(blog) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Internal Server Error" });
  }
};

const likeBlog = async (req, res) => {
  try {
    const { id } = req.params;
    const result = await db.queryAll("UPDATE tbl_blogs SET likes = likes + 1 WHERE id = ?", [id]);
    if (!result || result.affectedRows === 0) {
      return res.status(404).json({ message: "Blog not found" });
    }

    const blog = await db.select("tbl_blogs", "id, likes", "id = ?", [id]);
    res.json({ message: "Blog liked successfully", likes: blog.likes });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Internal Server Error" });
  }
};

const shareBlog = async (req, res) => {
  try {
    const { id } = req.params;
    const result = await db.queryAll("UPDATE tbl_blogs SET shares = shares + 1 WHERE id = ?", [id]);
    if (!result || result.affectedRows === 0) {
      return res.status(404).json({ message: "Blog not found" });
    }

    const blog = await db.select("tbl_blogs", "id, shares", "id = ?", [id]);
    res.json({ message: "Blog shared successfully", shares: blog.shares });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Internal Server Error" });
  }
};

const addComment = async (req, res) => {
  try {
    const { id } = req.params;

    await body("name").notEmpty().withMessage("Name is required").isLength({ max: 100 }).run(req);
    await body("email").isEmail().withMessage("Please enter a valid email address").run(req);
    await body("comment").notEmpty().withMessage("Comment is required").isLength({ max: 1000 }).run(req);

    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ errors: errors.array() });
    }

    const { name, email, comment } = req.body;

    const blog = await db.select("tbl_blogs", "id", "id = ?", [id]);
    if (!blog) {
      return res.status(404).json({ message: "Blog not found" });
    }

    const [inserted] = await Promise.all([
      db.insert("tbl_comments", {
        blog_id: id,
        name: name.trim(),
        email: email.trim().toLowerCase(),
        comment: comment.trim(),
      }),
      db.queryAll("UPDATE tbl_blogs SET comments = comments + 1 WHERE id = ?", [id]),
    ]);

    res.status(201).json({
      message: "Comment added successfully",
      comment: {
        id: inserted.insertId,
        name: name.trim(),
        comment: comment.trim(),
        created_at: new Date().toISOString(),
      },
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Internal Server Error" });
  }
};

// Public comments endpoint — excludes commenter emails (PII) and supports pagination
const getComments = async (req, res) => {
  try {
    const { id } = req.params;
    const { page, limit, offset } = parsePagination(req.query, {
      defaultLimit: 50,
      maxLimit: 100,
    });

    const blog = await db.select("tbl_blogs", "id", "id = ?", [id]);
    if (!blog) {
      return res.status(404).json({ message: "Blog not found" });
    }

    const [countRow, comments] = await Promise.all([
      db.queryOne("SELECT COUNT(*) AS count FROM tbl_comments WHERE blog_id = ?", [id]),
      db.queryAll(
        `SELECT id, name, comment, created_at
         FROM tbl_comments
         WHERE blog_id = ?
         ORDER BY created_at DESC
         LIMIT ? OFFSET ?`,
        [id, limit, offset]
      ),
    ]);

    res.json({
      comments,
      pagination: paginatedResponse(comments, countRow?.count || 0, page, limit).pagination,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Internal Server Error" });
  }
};

module.exports = {
  createBlog,
  getAllBlogs,
  getBlogById,
  updateBlog,
  deleteBlog,
  likeBlog,
  shareBlog,
  addComment,
  getComments,
};
