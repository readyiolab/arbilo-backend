const express = require('express');
const router = express.Router();
const multer = require('multer');
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (/^image\/(jpeg|png|webp|gif)$/.test(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error('Only image uploads are allowed'));
    }
  },
});
const {
  createBlog,
  updateBlog,
  deleteBlog,
  getAllBlogs,
  getBlogById,
  likeBlog,
  shareBlog,
  addComment,
  getComments,
} = require('../controllers/blogController');
const adminMiddleware = require('../middleware/adminMiddleware');
const { optionalAdminAuthMiddleware } = adminMiddleware;
const { publicApiLimiter } = require('../ratelimit/rateLimit');

router.post('/', adminMiddleware, upload.single('image'), createBlog);
router.put('/:id', adminMiddleware, upload.single('image'), updateBlog);
router.delete('/:id', adminMiddleware, deleteBlog);

router.get('/', optionalAdminAuthMiddleware, getAllBlogs);
router.get('/:id', optionalAdminAuthMiddleware, getBlogById);
router.post('/:id/like', publicApiLimiter, likeBlog);
router.post('/:id/share', publicApiLimiter, shareBlog);
router.post('/:id/comment', publicApiLimiter, addComment);
router.get('/:id/comments', getComments);

module.exports = router;
