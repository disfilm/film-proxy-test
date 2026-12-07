-- Büyük global CSV kataloğunda başlık önek aramasını ve varsayılan sıralamayı hızlandırır.
CREATE INDEX IF NOT EXISTS idx_global_movies_title_original_nocase
  ON global_movies(title_original COLLATE NOCASE);

CREATE INDEX IF NOT EXISTS idx_global_movies_title_tr_nocase
  ON global_movies(title_tr COLLATE NOCASE);

CREATE INDEX IF NOT EXISTS idx_global_movies_votes_rating
  ON global_movies(imdb_votes DESC, imdb_rating DESC);
