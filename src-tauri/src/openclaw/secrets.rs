//! One environment per OpsDeck process. Background refreshes never keep reopening a locked keyring.
use super::*;
use std::sync::LazyLock;

enum Cached {
    Found(Secret),
    Missing,
    Failed,
}
static CACHE: LazyLock<Mutex<HashMap<String, Cached>>> = LazyLock::new(Default::default);

pub(super) fn read(key: &str, background: bool) -> Result<Option<Secret>> {
    let mut cache = CACHE.lock().unwrap();
    let error = "Не удалось прочитать хранилище ключей OpenClaw";
    if background {
        match cache.get(key) {
            Some(Cached::Found(t)) => return Ok(Some(t.clone())),
            Some(Cached::Missing) => return Ok(None),
            Some(Cached::Failed) => return Err(error.into()),
            None => {}
        }
    }
    match store::secret_lookup(key) {
        Ok(value) => {
            let value = value.map(Secret::new);
            cache.insert(key.into(), value.clone().map_or(Cached::Missing, Cached::Found));
            Ok(value)
        }
        Err(_) => {
            cache.insert(key.into(), Cached::Failed);
            Err(error.into())
        }
    }
}

struct ForgetOnDrop<'a>(&'a str);
impl Drop for ForgetOnDrop<'_> {
    fn drop(&mut self) {
        CACHE.lock().unwrap().remove(self.0);
    }
}

pub(super) fn write(key: &str, value: &str) -> Result<()> {
    let _forget = ForgetOnDrop(key);
    if value.is_empty() {
        store::secret_delete(key);
        check(
            store::secret_lookup(key)?.map(Secret::new).is_none(),
            "Не удалось удалить токен OpenClaw",
        )
    } else {
        store::secret_set(key, value)
    }
}

pub(super) fn clear() {
    CACHE.lock().unwrap().clear();
}
